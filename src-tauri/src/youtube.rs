use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};

use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use url::Url;

use crate::models::{Chapter, DownloadProgress, DownloadResult, Song, StreamInfo, ToolStatus};

// Tauri copies external binaries beside the application executable at runtime.
// The `binaries/` prefix is only the source path used in tauri.conf.json.
const SIDECAR: &str = "yt-dlp";

#[derive(Clone, Debug)]
pub enum CookieSource {
    Browser(String),
    File(String),
}

#[derive(Default)]
pub struct DownloadManager {
    children: Mutex<HashMap<String, CommandChild>>,
    cancelled: Mutex<HashSet<String>>,
}

impl DownloadManager {
    pub fn cancel(&self, song_id: &str) -> Result<bool, String> {
        self.cancelled
            .lock()
            .map_err(|error| error.to_string())?
            .insert(song_id.to_string());
        let child = self
            .children
            .lock()
            .map_err(|error| error.to_string())?
            .remove(song_id);
        if let Some(child) = child {
            child
                .kill()
                .map_err(|error| format!("Could not cancel the download: {error}"))?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn reset(&self, song_id: &str) -> Result<(), String> {
        self.cancelled
            .lock()
            .map_err(|error| error.to_string())?
            .remove(song_id);
        Ok(())
    }

    fn is_cancelled(&self, song_id: &str) -> bool {
        self.cancelled
            .lock()
            .map(|items| items.contains(song_id))
            .unwrap_or(false)
    }
}

pub async fn search(
    app: &AppHandle,
    query: &str,
    limit: usize,
    page: usize,
    cookie_source: Option<&CookieSource>,
) -> Result<Vec<Song>, String> {
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }

    if query.starts_with("http://") || query.starts_with("https://") {
        if page > 0 {
            return Ok(Vec::new());
        }
        validate_youtube_url(query)?;
        let value = run_json(
            app,
            vec![
                "--dump-single-json".into(),
                "--no-playlist".into(),
                "--no-warnings".into(),
                query.into(),
            ],
            cookie_source,
        )
        .await?;
        return Ok(vec![song_from_value(&value)?]);
    }

    let page_size = limit.clamp(1, 25);
    let end = page_size.saturating_mul(page.saturating_add(1)).min(200);
    let start = page_size.saturating_mul(page).saturating_add(1);
    let target = format!("ytsearch{end}:{query}");
    let value = run_json(
        app,
        vec![
            "--dump-single-json".into(),
            "--flat-playlist".into(),
            "--no-warnings".into(),
            "--ignore-errors".into(),
            "--socket-timeout".into(),
            "20".into(),
            "--playlist-start".into(),
            start.to_string(),
            "--playlist-end".into(),
            end.to_string(),
            target,
        ],
        cookie_source,
    )
    .await?;

    let songs = value
        .get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| song_from_value(entry).ok())
        .collect();
    Ok(songs)
}

/// Lists the videos of a YouTube playlist (up to 500) without resolving them.
pub async fn playlist_songs(
    app: &AppHandle,
    url: &str,
    cookie_source: Option<&CookieSource>,
) -> Result<(String, Vec<Song>), String> {
    validate_youtube_url(url)?;
    let value = run_json(
        app,
        vec![
            "--dump-single-json".into(),
            "--flat-playlist".into(),
            "--yes-playlist".into(),
            "--no-warnings".into(),
            "--ignore-errors".into(),
            "--playlist-end".into(),
            "500".into(),
            url.into(),
        ],
        cookie_source,
    )
    .await?;
    let name = value
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("YouTube playlist")
        .to_string();
    let songs = value
        .get("entries")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| song_from_value(entry).ok())
        .collect();
    Ok((name, songs))
}

pub async fn resolve_stream(
    app: &AppHandle,
    video_id: &str,
    cookie_source: Option<&CookieSource>,
) -> Result<StreamInfo, String> {
    validate_video_id(video_id)?;
    let webpage_url = format!("https://www.youtube.com/watch?v={video_id}");
    let args = vec![
        "--dump-single-json".into(),
        "--no-playlist".into(),
        "--no-warnings".into(),
        "--socket-timeout".into(),
        "20".into(),
        "-f".into(),
        "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio[acodec!=none]/bestaudio/best".into(),
        webpage_url,
    ];
    // YouTube now and then issues a URL that stops after its first megabyte;
    // ask again (a fresh URL almost always works) before handing one over.
    const ATTEMPTS: usize = 3;
    let mut attempt = 0;
    let (value, stream_url) = loop {
        attempt += 1;
        let text = match run(app, args.clone()).await {
            Ok(text) => text,
            Err(error) if supports_official_player_fallback(&error) => return Err(error),
            Err(error) => retry_with_cookies(app, args.clone(), cookie_source, error).await?,
        };
        let value = parse_json(&text)?;
        let stream_url = value
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| "YouTube did not return a playable audio stream.".to_string())?
            .to_string();
        if attempt >= ATTEMPTS || crate::relay::serves_whole_stream(&stream_url).await {
            break (value, stream_url);
        }
    };
    Ok(StreamInfo {
        stream_url,
        playback_mode: "direct".into(),
        song: song_from_value(&value)?,
        chapters: chapters_from_value(&value),
    })
}

/// Looks up only a video's chapters, for songs that play without a stream
/// lookup (downloads and YouTube's own player).
pub async fn fetch_chapters(app: &AppHandle, video_id: &str) -> Result<Vec<Chapter>, String> {
    validate_video_id(video_id)?;
    if limited_recently() {
        // Chapters are a nicety; don't add to the problem.
        return Err(LIMITED.into());
    }
    let args = vec![
        "--dump-single-json".into(),
        "--no-playlist".into(),
        "--no-warnings".into(),
        "--ignore-no-formats-error".into(),
        "--socket-timeout".into(),
        "20".into(),
        format!("https://www.youtube.com/watch?v={video_id}"),
    ];
    Ok(chapters_from_value(&run_json(app, args, None).await?))
}

pub fn supports_official_player_fallback(error: &str) -> bool {
    let error = error.to_lowercase();
    error.contains("not available")
        || error.contains("unavailable")
        || error.contains("requested format")
        || error.contains("drm protected")
        || error.contains("age-restricted")
}

pub async fn tool_status(app: &AppHandle) -> ToolStatus {
    match run(app, vec!["--version".into()]).await {
        Ok(output) => ToolStatus {
            available: true,
            version: Some(output.trim().to_string()),
            message: "The bundled playback tool is ready.".into(),
        },
        Err(error) => ToolStatus {
            available: false,
            version: None,
            message: error,
        },
    }
}

pub async fn update_tool(app: &AppHandle) -> Result<ToolStatus, String> {
    let message = run(app, vec!["-U".into()]).await?;
    let mut status = tool_status(app).await;
    status.message = message.trim().to_string();
    Ok(status)
}

pub async fn download_mp3(
    app: &AppHandle,
    song: &Song,
    download_dir: &std::path::Path,
    cookie_source: Option<&CookieSource>,
    manager: &DownloadManager,
) -> Result<DownloadResult, String> {
    validate_video_id(&song.id)?;
    manager.reset(&song.id)?;
    std::fs::create_dir_all(download_dir)
        .map_err(|error| format!("Could not create the download folder: {error}"))?;
    let executable_dir = std::env::current_exe()
        .map_err(|error| error.to_string())?
        .parent()
        .ok_or_else(|| "Could not locate the bundled MP3 converter.".to_string())?
        .to_path_buf();
    let webpage_url = format!("https://www.youtube.com/watch?v={}", song.id);
    let output = run_download_with_cookie_fallback(
        app,
        vec![
            "--no-playlist".into(),
            "--no-warnings".into(),
            "--newline".into(),
            "--progress".into(),
            "--progress-delta".into(),
            "0.1".into(),
            "--progress-template".into(),
            "download:FEATHERTUNE_PROGRESS:%(progress._percent_str)s".into(),
            "--extract-audio".into(),
            "--audio-format".into(),
            "mp3".into(),
            "--audio-quality".into(),
            "0".into(),
            "--embed-thumbnail".into(),
            "--add-metadata".into(),
            "--windows-filenames".into(),
            "--ffmpeg-location".into(),
            executable_dir.to_string_lossy().into_owned(),
            "--paths".into(),
            download_dir.to_string_lossy().into_owned(),
            "--output".into(),
            "%(title).160B [%(id)s].%(ext)s".into(),
            "--print".into(),
            "after_move:filepath".into(),
            webpage_url,
        ],
        cookie_source,
        &song.id,
        manager,
    )
    .await?;
    let path = output
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .ok_or_else(|| "The download finished without returning a file path.".to_string())?
        .trim()
        .to_string();
    Ok(DownloadResult {
        path,
        title: song.title.clone(),
    })
}

async fn run_download_with_cookie_fallback(
    app: &AppHandle,
    args: Vec<String>,
    cookie_source: Option<&CookieSource>,
    song_id: &str,
    manager: &DownloadManager,
) -> Result<String, String> {
    match run_download_attempt(app, args.clone(), song_id, manager).await {
        Ok(output) => Ok(output),
        Err(original_error) => {
            if manager.is_cancelled(song_id) {
                return Err("Download cancelled.".into());
            }
            let Some(cookie_source) = cookie_source else {
                return Err(original_error);
            };
            let (mut authenticated_args, source_name) = match cookie_source {
                CookieSource::Browser(browser) => (
                    vec!["--cookies-from-browser".to_string(), browser.clone()],
                    browser.clone(),
                ),
                CookieSource::File(path) => (
                    vec!["--cookies".to_string(), path.clone()],
                    "cookies.txt".to_string(),
                ),
            };
            authenticated_args.extend(args);
            run_download_attempt(app, authenticated_args, song_id, manager)
                .await
                .map_err(|cookie_error| cookie_failure(original_error, &source_name, &cookie_error))
        }
    }
}

async fn run_download_attempt(
    app: &AppHandle,
    args: Vec<String>,
    song_id: &str,
    manager: &DownloadManager,
) -> Result<String, String> {
    let command = app
        .shell()
        .sidecar(SIDECAR)
        .map_err(|error| format!("The bundled playback tool is unavailable: {error}"))?;
    let (mut events, child) = command
        .args(args)
        .spawn()
        .map_err(|error| format!("Could not start the download: {error}"))?;
    manager
        .children
        .lock()
        .map_err(|error| error.to_string())?
        .insert(song_id.to_string(), child);
    let _ = app.emit(
        "download-progress",
        DownloadProgress {
            song_id: song_id.to_string(),
            percent: 0.0,
            status: "Starting".into(),
        },
    );
    let mut output_lines = Vec::new();
    let mut errors = Vec::new();
    let mut exit_code = None;
    while let Some(event) = events.recv().await {
        match event {
            CommandEvent::Stdout(bytes) => {
                let line = String::from_utf8_lossy(&bytes).trim().to_string();
                if let Some(value) = line
                    .find("FEATHERTUNE_PROGRESS:")
                    .map(|index| &line[index + "FEATHERTUNE_PROGRESS:".len()..])
                {
                    let percent = value
                        .trim()
                        .trim_end_matches('%')
                        .trim()
                        .parse::<f64>()
                        .unwrap_or_default()
                        .clamp(0.0, 100.0);
                    let _ = app.emit(
                        "download-progress",
                        DownloadProgress {
                            song_id: song_id.to_string(),
                            percent,
                            status: if percent >= 100.0 {
                                "Converting to MP3".into()
                            } else {
                                "Downloading".into()
                            },
                        },
                    );
                } else if !line.is_empty() {
                    output_lines.push(line);
                }
            }
            CommandEvent::Stderr(bytes) => {
                let line = String::from_utf8_lossy(&bytes).trim().to_string();
                if let Some(value) = line
                    .find("FEATHERTUNE_PROGRESS:")
                    .map(|index| &line[index + "FEATHERTUNE_PROGRESS:".len()..])
                {
                    let percent = value
                        .trim()
                        .trim_end_matches('%')
                        .trim()
                        .parse::<f64>()
                        .unwrap_or_default()
                        .clamp(0.0, 100.0);
                    let _ = app.emit(
                        "download-progress",
                        DownloadProgress {
                            song_id: song_id.to_string(),
                            percent,
                            status: if percent >= 100.0 {
                                "Converting to MP3".into()
                            } else {
                                "Downloading".into()
                            },
                        },
                    );
                } else if !line.is_empty() {
                    errors.push(line);
                }
            }
            CommandEvent::Error(error) => errors.push(error),
            CommandEvent::Terminated(payload) => {
                exit_code = payload.code;
                break;
            }
            _ => {}
        }
    }
    manager
        .children
        .lock()
        .map_err(|error| error.to_string())?
        .remove(song_id);
    if manager.is_cancelled(song_id) {
        return Err("Download cancelled.".into());
    }
    if exit_code != Some(0) {
        return Err(if errors.is_empty() {
            "The MP3 download did not complete.".into()
        } else {
            shorten_limited(errors.join("\n"))
        });
    }
    let _ = app.emit(
        "download-progress",
        DownloadProgress {
            song_id: song_id.to_string(),
            percent: 100.0,
            status: "Complete".into(),
        },
    );
    Ok(output_lines.join("\n"))
}

async fn run_json(
    app: &AppHandle,
    args: Vec<String>,
    cookie_source: Option<&CookieSource>,
) -> Result<Value, String> {
    parse_json(&run_with_cookie_fallback(app, args, cookie_source).await?)
}

fn parse_json(text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|error| format!("Could not read YouTube data: {error}"))
}

const LIMITED: &str = "YouTube is limiting requests from your connection right now. \
                       Try again later, or play a downloaded song.";

/// YouTube's "you're not a bot" check or too many requests: a passing problem
/// with the connection, not with the video.
pub fn is_limited(error: &str) -> bool {
    let error = error.to_lowercase();
    error.contains("not a bot") || error.contains("error 429") || error == LIMITED.to_lowercase()
}

/// When YouTube last turned a request away.
static LIMITED_AT: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

fn limited_recently() -> bool {
    LIMITED_AT
        .lock()
        .is_ok_and(|at| at.is_some_and(|at| at.elapsed().as_secs() < 10 * 60))
}

/// The message for a failed request that was tried again with cookies.
fn cookie_failure(original: String, source: &str, cookie_error: &str) -> String {
    if is_limited(&original) {
        // The details of the second try only bury what matters.
        log::info!("The retry using {source} failed too: {cookie_error}");
        original
    } else if cookie_error.to_lowercase().contains("dpapi") {
        format!(
            "{original}\n\n{source} cookies could not be decrypted by Windows DPAPI. Export YouTube cookies as a Netscape cookies.txt file and select it in Settings."
        )
    } else {
        format!("{original}\n\nAuthenticated retry using {source} also failed: {cookie_error}.")
    }
}

/// Swaps yt-dlp's long "not a bot" text for a short one.
fn shorten_limited(error: String) -> String {
    if !is_limited(&error) {
        return error;
    }
    if let Ok(mut at) = LIMITED_AT.lock() {
        *at = Some(std::time::Instant::now());
    }
    log::warn!("YouTube turned a request away: {}", error.lines().last().unwrap_or_default());
    LIMITED.into()
}

async fn run_with_cookie_fallback(
    app: &AppHandle,
    args: Vec<String>,
    cookie_source: Option<&CookieSource>,
) -> Result<String, String> {
    match run(app, args.clone()).await {
        Ok(output) => Ok(output),
        Err(error) => retry_with_cookies(app, args, cookie_source, error).await,
    }
}

/// Runs a request that failed with `original_error` again, signed in.
async fn retry_with_cookies(
    app: &AppHandle,
    args: Vec<String>,
    cookie_source: Option<&CookieSource>,
    original_error: String,
) -> Result<String, String> {
    let Some(cookie_source) = cookie_source else {
        return Err(original_error);
    };
    let (mut authenticated_args, source_name) = match cookie_source {
        CookieSource::Browser(browser) => {
            (vec!["--cookies-from-browser".to_string(), browser.clone()], browser.clone())
        }
        CookieSource::File(path) => {
            (vec!["--cookies".to_string(), path.clone()], "cookies.txt".to_string())
        }
    };
    authenticated_args.extend(args);
    run(app, authenticated_args)
        .await
        .map_err(|cookie_error| cookie_failure(original_error, &source_name, &cookie_error))
}

async fn run(app: &AppHandle, args: Vec<String>) -> Result<String, String> {
    let command = app
        .shell()
        .sidecar(SIDECAR)
        .map_err(|error| format!("The bundled playback tool is unavailable: {error}"))?;
    let output = command
        .args(args)
        .output()
        .await
        .map_err(|error| format!("Could not start the playback tool: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let normalized = stderr.to_lowercase();
        if normalized.contains("video is not available") || normalized.contains("video unavailable")
        {
            return Err(
                "This YouTube video is unavailable. It may be private, deleted, region-restricted, age-restricted, or no longer licensed."
                    .into(),
            );
        }
        return Err(if stderr.is_empty() {
            "YouTube could not provide this track.".into()
        } else {
            shorten_limited(stderr)
        });
    }
    String::from_utf8(output.stdout).map_err(|error| error.to_string())
}

/// A video's chapters in order; empty unless there are at least two.
fn chapters_from_value(value: &Value) -> Vec<Chapter> {
    let mut chapters: Vec<Chapter> = value
        .get("chapters")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|chapter| {
            let start = chapter.get("start_time")?.as_f64()?;
            let title = chapter.get("title").and_then(Value::as_str).unwrap_or_default().trim();
            Some(Chapter { title: title.to_string(), start })
        })
        .collect();
    chapters.sort_by(|a, b| a.start.total_cmp(&b.start));
    if chapters.len() < 2 {
        return Vec::new();
    }
    for (index, chapter) in chapters.iter_mut().enumerate() {
        if chapter.title.is_empty() {
            chapter.title = format!("Chapter {}", index + 1);
        }
    }
    chapters
}

fn song_from_value(value: &Value) -> Result<Song, String> {
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "A YouTube result was missing its ID.".to_string())?;
    validate_video_id(id)?;
    let title = value
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Unknown title")
        .to_string();
    let artist = ["artist", "uploader", "channel"]
        .iter()
        .find_map(|key| value.get(key).and_then(Value::as_str))
        .unwrap_or("Unknown artist")
        .to_string();
    let thumbnail = value
        .get("thumbnail")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .or_else(|| {
            value
                .get("thumbnails")
                .and_then(Value::as_array)
                .and_then(|items| items.last())
                .and_then(|item| item.get("url"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        });

    Ok(Song {
        id: id.to_string(),
        title,
        artist,
        thumbnail,
        duration: value.get("duration").and_then(Value::as_f64),
        webpage_url: format!("https://www.youtube.com/watch?v={id}"),
        ..Song::default()
    })
}

pub fn validate_youtube_url(value: &str) -> Result<(), String> {
    let url = Url::parse(value).map_err(|_| "That is not a valid URL.".to_string())?;
    let host = url
        .host_str()
        .unwrap_or_default()
        .trim_start_matches("www.")
        .to_ascii_lowercase();
    if matches!(
        host.as_str(),
        "youtube.com" | "m.youtube.com" | "music.youtube.com" | "youtu.be"
    ) {
        Ok(())
    } else {
        Err("Only YouTube and youtu.be links are supported.".into())
    }
}

fn validate_video_id(value: &str) -> Result<(), String> {
    if value.len() == 11
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        Ok(())
    } else {
        Err("The YouTube video ID is invalid.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_only_youtube_urls() {
        assert!(validate_youtube_url("https://youtu.be/dQw4w9WgXcQ").is_ok());
        assert!(validate_youtube_url("https://music.youtube.com/watch?v=dQw4w9WgXcQ").is_ok());
        assert!(validate_youtube_url("https://example.com/watch?v=dQw4w9WgXcQ").is_err());
    }

    #[test]
    fn explains_when_youtube_limits_the_connection() {
        let long = "ERROR: [youtube] N7i2pbw1OQM: Sign in to confirm you\u{fffd}re not a bot. Use --cookies";
        assert!(is_limited(long));
        assert!(is_limited("HTTP Error 429: Too Many Requests"));
        assert!(!is_limited("This video is not available"));
        let short = shorten_limited(long.into());
        assert_eq!(short, LIMITED);
        assert!(is_limited(&short) && limited_recently());
        assert_eq!(cookie_failure(short, "brave", "Could not copy Chrome cookie database"), LIMITED);
        assert!(cookie_failure("Private video".into(), "brave", "no").contains("brave also failed"));
    }

    #[test]
    fn reads_chapters() {
        let video = json!({"chapters": [
            {"start_time": 224, "end_time": 434, "title": "Second"},
            {"start_time": 0, "end_time": 224, "title": ""},
        ]});
        let chapters = chapters_from_value(&video);
        assert_eq!(chapters.len(), 2);
        assert_eq!((chapters[0].title.as_str(), chapters[0].start), ("Chapter 1", 0.0));
        assert_eq!((chapters[1].title.as_str(), chapters[1].start), ("Second", 224.0));
        let single = json!({"chapters": [{"start_time": 0, "title": "All"}]});
        assert!(chapters_from_value(&single).is_empty());
        assert!(chapters_from_value(&json!({"chapters": null})).is_empty());
    }

    #[test]
    fn parses_search_results() {
        let song = song_from_value(&json!({
            "id": "dQw4w9WgXcQ",
            "title": "Never Gonna Give You Up",
            "uploader": "Rick Astley",
            "duration": 213.0
        }))
        .unwrap();
        assert_eq!(song.artist, "Rick Astley");
        assert_eq!(song.duration, Some(213.0));
    }

    #[test]
    fn routes_restricted_formats_to_official_player() {
        assert!(supports_official_player_fallback(
            "ERROR: Requested format is not available"
        ));
        assert!(supports_official_player_fallback(
            "This video is DRM protected"
        ));
        assert!(!supports_official_player_fallback(
            "Could not start the playback tool"
        ));
    }
}
