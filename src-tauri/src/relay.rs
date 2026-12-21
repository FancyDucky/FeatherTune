//! `ftstream://` relays YouTube audio streams to the player.
//!
//! googlevideo.com sends no CORS headers, so the WebView's audio engine (used
//! for the equaliser and volume leveling) would only hear silence from a
//! direct stream. The relay fetches the stream itself, one bounded byte range
//! at a time like YouTube's own player does, and hands it to the page with the
//! headers the audio engine needs.

use std::sync::OnceLock;
use std::time::Duration;

use tauri::http::{header, Request, Response, StatusCode};
use url::Url;

/// Largest slice served per request; the media element asks for the rest.
const CHUNK_BYTES: u64 = 1024 * 1024;

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            )
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .build()
            .expect("the HTTP client configuration is valid")
    })
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                let hex = std::str::from_utf8(bytes.get(index + 1..index + 3)?).ok()?;
                output.push(u8::from_str_radix(hex, 16).ok()?);
                index += 3;
            }
            byte => {
                output.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(output).ok()
}

/// The stream URL is the percent-encoded request path. Only YouTube's media
/// hosts are relayed, so the protocol cannot be used to reach anything else.
pub fn target_url(path: &str) -> Result<Url, String> {
    let decoded = percent_decode(path.trim_start_matches('/'))
        .ok_or_else(|| "The stream address is malformed.".to_string())?;
    let url = Url::parse(&decoded).map_err(|_| "The stream address is invalid.".to_string())?;
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if url.scheme() != "https" || !host.ends_with(".googlevideo.com") {
        return Err("Only YouTube audio streams can be relayed.".into());
    }
    Ok(url)
}

/// Parses a single `bytes=start-[end]` range and caps it to one chunk.
pub fn requested_range(value: Option<&str>) -> (u64, u64) {
    let (start, end) = value
        .and_then(|value| value.trim().strip_prefix("bytes="))
        .and_then(|value| value.split(',').next())
        .and_then(|value| value.split_once('-'))
        .map(|(start, end)| (start.trim().parse().ok(), end.trim().parse::<u64>().ok()))
        .and_then(|(start, end)| start.map(|start: u64| (start, end)))
        .unwrap_or((0, None));
    let capped = start + CHUNK_BYTES - 1;
    (start, end.map_or(capped, |end| end.min(capped)).max(start))
}

/// The file size YouTube put in a stream URL (`clen`), when present.
fn content_length(url: &Url) -> Option<u64> {
    url.query_pairs()
        .find(|(key, _)| key == "clen")
        .and_then(|(_, value)| value.parse().ok())
}

/// Some stream URLs YouTube hands out serve only about the first megabyte
/// and refuse every later byte (HTTP 403), which stalls playback about a
/// minute in. Asking for the file's last two bytes tells them apart. Anything
/// other than a clear refusal counts as usable, so a slow network never
/// blocks playback.
pub async fn serves_whole_stream(stream_url: &str) -> bool {
    let Ok(url) = Url::parse(stream_url) else {
        return true;
    };
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    if !host.ends_with(".googlevideo.com") {
        return true;
    }
    let Some(range) = tail_probe_range(content_length(&url)) else {
        return true;
    };
    let probe = client()
        .get(url)
        .header(header::RANGE, range)
        .timeout(Duration::from_secs(8))
        .send()
        .await;
    !matches!(probe, Ok(response) if response.status() == StatusCode::FORBIDDEN)
}

/// The range for [`serves_whole_stream`]: the last two bytes of a stream
/// longer than what even a refused URL still serves.
fn tail_probe_range(length: Option<u64>) -> Option<String> {
    let length = length?;
    (length > CHUNK_BYTES + CHUNK_BYTES / 4).then(|| format!("bytes={}-{}", length - 2, length - 1))
}

fn plain(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CONTENT_TYPE, "text/plain")
        .body(message.as_bytes().to_vec())
        .unwrap_or_default()
}

pub async fn handle(request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let url = match target_url(request.uri().path()) {
        Ok(url) => url,
        Err(message) => return plain(StatusCode::FORBIDDEN, &message),
    };
    let range = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok());
    let (start, end) = requested_range(range);

    let upstream = match client()
        .get(url)
        .header(header::RANGE, format!("bytes={start}-{end}"))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            log::warn!("Stream relay request failed: {error}");
            return plain(StatusCode::BAD_GATEWAY, "The audio stream could not be reached.");
        }
    };

    let status = upstream.status();
    let content_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("audio/mp4")
        .to_string();
    let content_range = upstream
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .map(ToOwned::to_owned);
    if !status.is_success() {
        // 403 here means the URL expired or was refused; the player re-resolves.
        return plain(
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            "YouTube refused the audio stream.",
        );
    }
    let body = match upstream.bytes().await {
        Ok(body) => body.to_vec(),
        Err(error) => {
            log::warn!("Stream relay read failed: {error}");
            return plain(StatusCode::BAD_GATEWAY, "The audio stream was interrupted.");
        }
    };

    let mut builder = Response::builder()
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "content-range, content-length, accept-ranges",
        )
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, body.len())
        .header(header::CACHE_CONTROL, "no-store");
    builder = match (status.as_u16(), content_range) {
        (206, Some(content_range)) => builder
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, content_range),
        _ => builder.status(StatusCode::OK),
    };
    builder.body(body).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_youtube_media_hosts_are_relayed() {
        let encoded = "https%3A%2F%2Frr1---sn-abc.googlevideo.com%2Fvideoplayback%3Fid%3D1%26mime%3Daudio%252Fmp4";
        let url = target_url(&format!("/{encoded}")).expect("googlevideo is allowed");
        assert_eq!(url.host_str(), Some("rr1---sn-abc.googlevideo.com"));
        assert_eq!(
            url.query_pairs().find(|(key, _)| key == "mime").map(|(_, value)| value.into_owned()),
            Some("audio/mp4".into())
        );
        assert!(target_url("/https%3A%2F%2Fexample.com%2Fa").is_err());
        assert!(target_url("/http%3A%2F%2Fr.googlevideo.com%2Fa").is_err());
        assert!(target_url("/https%3A%2F%2Fgooglevideo.com.evil.net%2Fa").is_err());
    }

    #[test]
    fn reads_the_stream_size_from_the_url() {
        let url = Url::parse("https://rr1---sn-x.googlevideo.com/videoplayback?mime=audio%2Fmp4&clen=3748831&dur=231.4").unwrap();
        assert_eq!(content_length(&url), Some(3_748_831));
        let url = Url::parse("https://rr1---sn-x.googlevideo.com/videoplayback?mime=audio").unwrap();
        assert_eq!(content_length(&url), None);
    }

    #[test]
    fn probes_the_end_of_long_streams_only() {
        assert_eq!(tail_probe_range(Some(3_748_831)).as_deref(), Some("bytes=3748829-3748830"));
        assert_eq!(tail_probe_range(Some(900_000)), None);
        assert_eq!(tail_probe_range(None), None);
    }

    #[test]
    fn ranges_are_capped_to_one_chunk() {
        assert_eq!(requested_range(None), (0, CHUNK_BYTES - 1));
        assert_eq!(requested_range(Some("bytes=0-")), (0, CHUNK_BYTES - 1));
        assert_eq!(requested_range(Some("bytes=500-999")), (500, 999));
        assert_eq!(
            requested_range(Some("bytes=10-99999999")),
            (10, 10 + CHUNK_BYTES - 1)
        );
        assert_eq!(requested_range(Some("garbage")), (0, CHUNK_BYTES - 1));
    }
}
