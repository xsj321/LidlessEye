//! Small AWS Signature V4 client for the two object-store operations DuckDB's
//! httpfs extension does not expose: deleting a published object after a
//! manifest swap, and listing a tenant prefix for orphan reconciliation.
//!
//! Reads and writes still go through DuckDB so there is exactly one code path
//! for Parquet encoding and S3 credentials. This module only signs DELETE and
//! ListObjectsV2 requests with the same `S3Config` and endpoint style.

use std::collections::HashSet;
use std::time::{Duration, SystemTime};

use reqwest::Method;
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

use crate::error::{Error, Result};
use crate::store::S3Config;

const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb924\
27ae41e4649b934ca495991b7852b855";

struct Credentials {
    access_key: String,
    secret_key: String,
    session_token: Option<String>,
}

fn credentials(s3: &S3Config) -> Result<Credentials> {
    let access_key = s3
        .access_key_id
        .clone()
        .or_else(|| std::env::var("AWS_ACCESS_KEY_ID").ok())
        .ok_or_else(|| Error::Db("S3 credentials are not configured for cleanup".into()))?;
    let secret_key = s3
        .secret_access_key
        .clone()
        .or_else(|| std::env::var("AWS_SECRET_ACCESS_KEY").ok())
        .ok_or_else(|| Error::Db("S3 secret access key is not configured for cleanup".into()))?;
    Ok(Credentials {
        access_key,
        secret_key,
        session_token: std::env::var("AWS_SESSION_TOKEN").ok(),
    })
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push_str(&format!("{byte:02X}"));
        }
    }
    out
}

fn encode_key(key: &str) -> String {
    key.split('/')
        .map(percent_encode)
        .collect::<Vec<_>>()
        .join("/")
}

fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        let digest = Sha256::digest(key);
        block[..digest.len()].copy_from_slice(&digest);
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    let mut inner_pad = [0u8; 64];
    let mut outer_pad = [0u8; 64];
    for i in 0..64 {
        inner_pad[i] = block[i] ^ 0x36;
        outer_pad[i] = block[i] ^ 0x5c;
    }
    inner.update(inner_pad);
    inner.update(message);
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(outer_pad);
    outer.update(inner_hash);
    outer.finalize().into()
}

fn parse_uri<'a>(uri: &'a str) -> Result<(&'a str, &'a str)> {
    let rest = uri
        .strip_prefix("s3://")
        .ok_or_else(|| Error::Db(format!("not an S3 URI: {uri}")))?;
    let (bucket, key) = rest
        .split_once('/')
        .ok_or_else(|| Error::Db(format!("S3 URI has no object key: {uri}")))?;
    if bucket.is_empty() || key.is_empty() {
        return Err(Error::Db(format!("incomplete S3 URI: {uri}")));
    }
    Ok((bucket, key))
}

struct RequestTarget {
    scheme: String,
    host: String,
    canonical_uri: String,
}

fn target(s3: &S3Config, bucket: &str, key: &str) -> Result<RequestTarget> {
    let endpoint = s3.endpoint.as_deref().unwrap_or("s3.amazonaws.com");
    let (explicit_scheme, rest) = if let Some(rest) = endpoint.strip_prefix("https://") {
        (Some("https"), rest)
    } else if let Some(rest) = endpoint.strip_prefix("http://") {
        (Some("http"), rest)
    } else {
        (None, endpoint)
    };
    let scheme = explicit_scheme
        .unwrap_or(if s3.use_ssl.unwrap_or(false) {
            "https"
        } else {
            "http"
        })
        .to_string();
    let (endpoint_host, base) = match rest.split_once('/') {
        Some((host, path)) => (host, format!("/{}", path.trim_matches('/'))),
        None => (rest, String::new()),
    };
    if endpoint_host.is_empty() {
        return Err(Error::Db("S3 endpoint has no host".into()));
    }
    let host_style = matches!(s3.url_style.as_deref(), Some("host") | Some("vhost"));
    let encoded_key = encode_key(key);
    let (host, canonical_uri) = if host_style {
        // Preserve the endpoint port while putting the bucket in the hostname:
        // `bucket.minio.example:9000`, not `bucket.minio.example:9000`.
        let virtual_host = match endpoint_host.rsplit_once(':') {
            Some((name, port)) if !name.contains(']') || name.starts_with('[') => {
                format!("{bucket}.{name}:{port}")
            }
            _ => format!("{bucket}.{endpoint_host}"),
        };
        let uri = if base.is_empty() {
            format!("/{encoded_key}")
        } else {
            format!("{base}/{encoded_key}")
        };
        (virtual_host, uri)
    } else {
        let uri = if key.is_empty() {
            format!("/{bucket}{base}")
        } else {
            format!("/{bucket}{base}/{encoded_key}")
        };
        (endpoint_host.to_string(), uri)
    };
    Ok(RequestTarget {
        scheme,
        host,
        canonical_uri,
    })
}

fn canonical_query(query: &[(&str, &str)]) -> String {
    let mut pairs: Vec<(String, String)> = query
        .iter()
        .map(|(key, value)| (percent_encode(key), percent_encode(value)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(key, value)| {
            if value.is_empty() {
                key
            } else {
                format!("{key}={value}")
            }
        })
        .collect::<Vec<_>>()
        .join("&")
}

fn build_url(target: &RequestTarget, query: &str) -> String {
    if query.is_empty() {
        format!(
            "{}://{}{}",
            target.scheme, target.host, target.canonical_uri
        )
    } else {
        format!(
            "{}://{}{}?{query}",
            target.scheme, target.host, target.canonical_uri
        )
    }
}

fn send(
    s3: &S3Config,
    method: Method,
    bucket: &str,
    key: &str,
    query: &[(&str, &str)],
) -> Result<reqwest::blocking::Response> {
    let creds = credentials(s3)?;
    let target = target(s3, bucket, key)?;
    let query = canonical_query(query);
    let url = build_url(&target, &query);
    let now = OffsetDateTime::from(SystemTime::now()).to_offset(time::UtcOffset::UTC);
    let amz_date = format!(
        "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    );
    let datestamp = &amz_date[..8];
    let region = s3
        .region
        .clone()
        .or_else(|| std::env::var("AWS_REGION").ok())
        .unwrap_or_else(|| "us-east-1".into());
    let payload_hash = EMPTY_SHA256;
    let mut headers: Vec<(&str, String)> = vec![
        ("host", target.host.clone()),
        ("x-amz-content-sha256", payload_hash.to_string()),
        ("x-amz-date", amz_date.clone()),
    ];
    if let Some(token) = &creds.session_token {
        headers.push(("x-amz-security-token", token.clone()));
    }
    headers.sort_by(|a, b| a.0.cmp(b.0));
    let signed_headers = headers
        .iter()
        .map(|(name, _)| *name)
        .collect::<Vec<_>>()
        .join(";");
    let canonical_headers = headers
        .iter()
        .map(|(name, value)| format!("{name}:{value}\n"))
        .collect::<String>();
    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method.as_str(),
        target.canonical_uri,
        query,
        canonical_headers,
        signed_headers,
        payload_hash
    );
    let scope = format!("{datestamp}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let k_date = hmac_sha256(
        format!("AWS4{}", creds.secret_key).as_bytes(),
        datestamp.as_bytes(),
    );
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature_bytes = hmac_sha256(&k_signing, string_to_sign.as_bytes());
    let signature: String = signature_bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        creds.access_key
    );
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|err| Error::Db(format!("building the S3 cleanup client: {err}")))?;
    let mut request = client
        .request(method, &url)
        .header("x-amz-date", &amz_date)
        .header("x-amz-content-sha256", payload_hash)
        .header("authorization", authorization);
    if let Some(token) = &creds.session_token {
        request = request.header("x-amz-security-token", token);
    }
    request
        .send()
        .map_err(|err| Error::Db(format!("S3 request to {url} failed: {err}")))
}

fn response_error(response: reqwest::blocking::Response, what: &str) -> Error {
    let status = response.status();
    let body = response.text().unwrap_or_default();
    Error::Db(format!("{what} failed with HTTP {status}: {body}"))
}

/// Delete one S3 object. A missing object counts as success: cleanup is
/// idempotent and must not make a later manifest operation look failed.
pub(crate) fn delete_uri(s3: &S3Config, uri: &str) -> Result<()> {
    let (bucket, key) = parse_uri(uri)?;
    let response = send(s3, Method::DELETE, bucket, key, &[])?;
    if response.status().is_success() || response.status().as_u16() == 404 {
        return Ok(());
    }
    Err(response_error(response, &format!("deleting {uri}")))
}

fn xml_unescape(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn tag_value<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(&xml[start..end])
}

fn contents_blocks(xml: &str) -> Vec<&str> {
    let mut blocks = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<Contents>") {
        let after = &rest[start + "<Contents>".len()..];
        let Some(end) = after.find("</Contents>") else {
            break;
        };
        blocks.push(&after[..end]);
        rest = &after[end + "</Contents>".len()..];
    }
    blocks
}

fn list_objects(
    s3: &S3Config,
    bucket: &str,
    prefix: &str,
) -> Result<Vec<(String, Option<SystemTime>)>> {
    let mut token: Option<String> = None;
    let mut out = Vec::new();
    loop {
        let mut query: Vec<(&str, &str)> = vec![("list-type", "2"), ("prefix", prefix)];
        if let Some(token) = &token {
            query.push(("continuation-token", token.as_str()));
        }
        let response = send(s3, Method::GET, bucket, "", &query)?;
        if !response.status().is_success() {
            return Err(response_error(response, "listing S3 objects"));
        }
        let body = response
            .text()
            .map_err(|err| Error::Db(format!("reading the S3 listing: {err}")))?;
        for block in contents_blocks(&body) {
            let Some(key) = tag_value(block, "Key") else {
                continue;
            };
            let modified = tag_value(block, "LastModified").and_then(|value| {
                OffsetDateTime::parse(&xml_unescape(value), &Rfc3339)
                    .ok()
                    .map(SystemTime::from)
            });
            out.push((xml_unescape(key), modified));
        }
        let truncated = tag_value(&body, "IsTruncated")
            .map(xml_unescape)
            .is_some_and(|value| value.eq_ignore_ascii_case("true"));
        if !truncated {
            break;
        }
        token = tag_value(&body, "NextContinuationToken").map(xml_unescape);
        if token.is_none() {
            break;
        }
    }
    Ok(out)
}

/// Delete objects under `base_uri` that are not named by the current manifest.
///
/// Only files in the storage table directories are considered, and only those
/// older than `min_age`, so an upload that is still on its way to being
/// published by another process is never mistaken for an orphan.
pub(crate) fn reconcile_orphans(
    s3: &S3Config,
    base_uri: &str,
    live: &HashSet<String>,
    tables: &[&str],
    min_age: Duration,
) -> Result<usize> {
    let probe = format!("{}/__placeholder", base_uri.trim_end_matches('/'));
    let (bucket_ref, key_ref) = parse_uri(&probe)?;
    let bucket = bucket_ref.to_string();
    let base_key = key_ref
        .strip_suffix("/__placeholder")
        .unwrap_or("")
        .to_string();
    let prefix = if base_key.is_empty() {
        String::new()
    } else {
        format!("{base_key}/")
    };
    let mut deleted = 0usize;
    for (key, modified) in list_objects(s3, &bucket, &prefix)? {
        let relative = key.strip_prefix(&prefix).unwrap_or(&key);
        let Some((table, _)) = relative.split_once('/') else {
            continue;
        };
        if !tables.contains(&table) {
            continue;
        }
        if modified.is_some_and(|at| {
            SystemTime::now()
                .duration_since(at)
                .map_or(false, |age| age < min_age)
        }) {
            continue;
        }
        let uri = format!("s3://{bucket}/{key}");
        if live.contains(&uri) {
            continue;
        }
        delete_uri(s3, &uri)?;
        deleted += 1;
    }
    Ok(deleted)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s3(style: &str) -> S3Config {
        S3Config {
            bucket: "bucket".into(),
            prefix: "tenants/t1".into(),
            endpoint: Some("http://127.0.0.1:9000/base".into()),
            region: Some("us-east-1".into()),
            access_key_id: Some("key".into()),
            secret_access_key: Some("secret".into()),
            use_ssl: Some(false),
            url_style: Some(style.into()),
        }
    }

    #[test]
    fn hmac_sha256_matches_rfc_4231_case_1() {
        let mac = hmac_sha256(&[0x0b; 20], b"Hi There");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn aws_uri_encoding_keeps_only_unreserved_bytes_and_slashes() {
        assert_eq!(percent_encode("a b/c+d~._-"), "a%20b%2Fc%2Bd~._-");
        assert_eq!(encode_key("a b/c+d"), "a%20b/c%2Bd");
        assert_eq!(
            canonical_query(&[("prefix", "a b/"), ("list-type", "2")]),
            "list-type=2&prefix=a%20b%2F"
        );
    }

    #[test]
    fn s3_targets_match_path_and_virtual_host_styles() {
        let path = target(&s3("path"), "bucket", "a b.parquet").unwrap();
        assert_eq!(path.scheme, "http");
        assert_eq!(path.host, "127.0.0.1:9000");
        assert_eq!(path.canonical_uri, "/bucket/base/a%20b.parquet");

        let host = target(&s3("host"), "bucket", "a b.parquet").unwrap();
        assert_eq!(host.host, "bucket.127.0.0.1:9000");
        assert_eq!(host.canonical_uri, "/base/a%20b.parquet");

        // A listing request has an empty key: path style must not add a
        // trailing slash after the bucket, and the prefix is sent as a query
        // parameter instead.
        let list = target(&s3("path"), "bucket", "").unwrap();
        assert_eq!(list.canonical_uri, "/bucket/base");
    }

    #[test]
    fn s3_listing_xml_parses_keys_and_escaping() {
        let xml = "<ListBucketResult>\
            <Contents><Key>tenants/t1/samples/a&amp;b.parquet</Key>\
            <LastModified>2026-12-15T01:02:03.000Z</LastModified></Contents>\
            <IsTruncated>false</IsTruncated></ListBucketResult>";
        let blocks = contents_blocks(xml);
        assert_eq!(blocks.len(), 1);
        assert_eq!(
            xml_unescape(tag_value(blocks[0], "Key").unwrap()),
            "tenants/t1/samples/a&b.parquet"
        );
        assert_eq!(
            tag_value(blocks[0], "LastModified"),
            Some("2026-12-15T01:02:03.000Z")
        );
        assert_eq!(tag_value(xml, "IsTruncated"), Some("false"));
    }
}
