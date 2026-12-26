mod db;
mod discord;
mod extras;
mod importer;
mod models;
mod recommend;
mod relay;
mod tab_audio;
mod voice_stream;
mod youtube;
mod youtube_account;

use std::sync::Mutex;

use base64::Engine;
use db::Database;
use models::{
    Chapter, DownloadResult, FeedbackUpdate, OAuthConfig, Playlist, QueueState, Song, StreamInfo,
    Suggestion, ToolStatus, YouTubeAuthStatus,
};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};
use walkdir::WalkDir;

struct AppState {
    database: Mutex<Database>,
    downloads: youtube::DownloadManager,
}

/// Reads a saved setting from anywhere in the backend.
pub(crate) fn read_setting(app: &AppHandle, key: &str) -> Option<String> {
    let state = app.try_state::<AppState>()?;
    let database = state.database.lock().ok()?;
    database.get_setting(key).ok().flatten()
}

pub(crate) fn write_setting(app: &AppHandle, key: &str, value: &str) -> Result<(), String> {
    let state = app
        .try_state::<AppState>()
        .ok_or_else(|| "FeatherTune is still starting.".to_string())?;
    let database = state.database.lock().map_err(|error| error.to_string())?;
    database.set_setting(key, value)
}

pub(crate) fn cookie_source(app: &AppHandle) -> Option<youtube::CookieSource> {
    let state = app.try_state::<AppState>()?;
    playback_cookie_source(&state).ok().flatten()
}

fn playback_cookie_source(
    state: &State<'_, AppState>,
) -> Result<Option<youtube::CookieSource>, String> {
    let database = state.database.lock().map_err(|error| error.to_string())?;
    let cookie_file = database.get_setting("cookie_file")?.unwrap_or_default();
    if !cookie_file.is_empty() && std::path::Path::new(&cookie_file).is_file() {
        return Ok(Some(youtube::CookieSource::File(cookie_file)));
    }
    let browser = database.get_setting("cookie_browser")?.unwrap_or_default();
    Ok(match browser.as_str() {
        "edge" | "chrome" | "firefox" | "brave" | "vivaldi" => {
            Some(youtube::CookieSource::Browser(browser))
        }
        _ => None,
    })
}

#[tauri::command]
async fn search_youtube(
    app: AppHandle,
    state: State<'_, AppState>,
    query: String,
    page: Option<usize>,
) -> Result<Vec<Song>, String> {
    let cookie_source = playback_cookie_source(&state)?;
    let songs =
        youtube::search(&app, &query, 15, page.unwrap_or(0), cookie_source.as_ref()).await?;
    let database = state.database.lock().map_err(|error| error.to_string())?;
    songs
        .into_iter()
        .map(|song| database.merge_library_data(song))
        .collect()
}

#[tauri::command]
async fn resolve_stream(
    app: AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    song: Option<Song>,
) -> Result<StreamInfo, String> {
    let cookie_source = playback_cookie_source(&state)?;
    let resolved = youtube::resolve_stream(&app, &video_id, cookie_source.as_ref()).await;
    let database = state.database.lock().map_err(|error| error.to_string())?;
    match resolved {
        Ok(mut stream) => {
            app.state::<discord::Discord>()
                .remember_stream(&video_id, &stream.stream_url);
            stream.song = database.merge_library_data(stream.song)?;
            database.upsert_song(&stream.song)?;
            database.save_chapters(&video_id, &stream.chapters)?;
            Ok(stream)
        }
        Err(error)
            if youtube::supports_official_player_fallback(&error) || youtube::is_limited(&error) =>
        {
            let fallback_song = song
                .or_else(|| database.get_song(&video_id).ok().flatten())
                .unwrap_or_else(|| Song {
                    id: video_id.clone(),
                    title: "YouTube audio".into(),
                    webpage_url: format!("https://www.youtube.com/watch?v={video_id}"),
                    ..Song::default()
                });
            Ok(StreamInfo {
                stream_url: format!("https://www.youtube.com/embed/{video_id}"),
                playback_mode: "youtube".into(),
                song: database.merge_library_data(fallback_song)?,
                chapters: Vec::new(),
            })
        }
        Err(error) => Err(error),
    }
}

/// A song's chapters: remembered from when its stream was found, or looked up
/// once for songs that play without one.
#[tauri::command]
async fn song_chapters(
    app: AppHandle,
    state: State<'_, AppState>,
    video_id: String,
) -> Result<Vec<Chapter>, String> {
    let saved = {
        let database = state.database.lock().map_err(|error| error.to_string())?;
        database.get_chapters(&video_id)?
    };
    if let Some(chapters) = saved {
        return Ok(chapters);
    }
    let chapters = youtube::fetch_chapters(&app, &video_id).await?;
    let database = state.database.lock().map_err(|error| error.to_string())?;
    database.save_chapters(&video_id, &chapters)?;
    Ok(chapters)
}

#[tauri::command]
fn save_feedback(state: State<'_, AppState>, update: FeedbackUpdate) -> Result<Song, String> {
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .save_feedback(&update)
}

#[tauri::command]
fn record_listen(
    state: State<'_, AppState>,
    song: Song,
    completed: bool,
    skipped: bool,
) -> Result<(), String> {
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .record_listen(&song, completed, skipped)
}

#[tauri::command]
fn list_tracks(state: State<'_, AppState>, filter: String) -> Result<Vec<Song>, String> {
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .list_tracks(&filter)
}

#[tauri::command]
fn save_queue(state: State<'_, AppState>, queue: QueueState) -> Result<(), String> {
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .save_queue(&queue)
}

#[tauri::command]
fn load_queue(state: State<'_, AppState>) -> Result<QueueState, String> {
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .load_queue()
}

#[tauri::command]
fn set_setting(state: State<'_, AppState>, key: String, value: String) -> Result<(), String> {
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .set_setting(&key, &value)
}

#[tauri::command]
fn get_setting(state: State<'_, AppState>, key: String) -> Result<Option<String>, String> {
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .get_setting(&key)
}

#[tauri::command]
async fn get_recommendations(
    app: AppHandle,
    state: State<'_, AppState>,
    genre: Option<String>,
    page: usize,
    exclude_ids: Vec<String>,
) -> Result<Vec<Suggestion>, String> {
    let mut profile = state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .recommendation_profile()?;
    let cookie_source = playback_cookie_source(&state)?;
    let selected_genre = genre
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty() && value.len() <= 40);
    if let Some(genre) = &selected_genre {
        let genre_weight = profile
            .genre_scores
            .get(&genre.to_lowercase())
            .copied()
            .unwrap_or(0.5);
        profile.seeds = [
            format!("{genre} music"),
            format!("{genre} new songs"),
            format!("{genre} playlist"),
            format!("{genre} hidden gems"),
        ]
        .into_iter()
        .map(|query| models::RecommendationSeed {
            query,
            reason: format!("More from {genre}"),
            weight: genre_weight,
        })
        .collect();
    } else if profile.seeds.len() == 1 && profile.seeds[0].weight == 0.0 {
        profile.seeds.extend([
            models::RecommendationSeed {
                query: "new music".into(),
                reason: "Popular new music".into(),
                weight: 0.0,
            },
            models::RecommendationSeed {
                query: "indie music".into(),
                reason: "Something different to explore".into(),
                weight: 0.0,
            },
            models::RecommendationSeed {
                query: "music hidden gems".into(),
                reason: "A discovery pick".into(),
                weight: 0.0,
            },
        ]);
    }

    let page_hint = match page % 6 {
        0 => "",
        1 => " playlist",
        2 => " mix",
        3 => " new releases",
        4 => " essentials",
        _ => " deep cuts",
    };
    let mut candidates = Vec::new();
    for seed in &profile.seeds {
        let cycle = page / 6;
        let query = if cycle == 0 {
            format!("{}{page_hint}", seed.query)
        } else {
            format!("{}{page_hint} {}", seed.query, cycle + 1)
        };
        if let Ok(songs) = youtube::search(&app, &query, 12, 0, cookie_source.as_ref()).await {
            candidates.extend(
                songs
                    .into_iter()
                    .map(|song| (song, seed.reason.clone(), seed.weight)),
            );
        }
    }
    candidates.retain(|(song, _, _)| {
        !exclude_ids.contains(&song.id)
            && !profile.hidden_ids.contains(&song.id)
            && !profile.disliked_ids.contains(&song.id)
            && !song.hidden
            && !song.disliked
    });

    let database = state.database.lock().map_err(|error| error.to_string())?;
    let candidates = candidates
        .into_iter()
        .map(|(song, reason, weight)| {
            database
                .merge_library_data(song)
                .map(|song| (song, reason, weight))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(recommend::rank(candidates, &profile, 24))
}

#[tauri::command]
async fn playback_tool_status(app: AppHandle) -> ToolStatus {
    youtube::tool_status(&app).await
}

#[tauri::command]
async fn update_playback_tool(app: AppHandle) -> Result<ToolStatus, String> {
    youtube::update_tool(&app).await
}

#[tauri::command]
fn get_download_directory(app: AppHandle, state: State<'_, AppState>) -> Result<String, String> {
    if let Some(saved) = state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .get_setting("download_directory")?
        .filter(|value| !value.is_empty())
    {
        return Ok(saved);
    }
    app.path()
        .download_dir()
        .map(|path| path.to_string_lossy().into_owned())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_download_directory(state: State<'_, AppState>, directory: String) -> Result<(), String> {
    let path = std::path::PathBuf::from(directory.trim());
    if path.as_os_str().is_empty() {
        return Err("Choose a valid download folder.".into());
    }
    std::fs::create_dir_all(&path)
        .map_err(|error| format!("Could not use that download folder: {error}"))?;
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .set_setting("download_directory", &path.to_string_lossy())
}

#[tauri::command]
async fn download_song(
    app: AppHandle,
    state: State<'_, AppState>,
    song: Song,
) -> Result<DownloadResult, String> {
    let directory = get_download_directory(app.clone(), state.clone())?;
    let cookie_source = playback_cookie_source(&state)?;
    let result = youtube::download_mp3(
        &app,
        &song,
        std::path::Path::new(&directory),
        cookie_source.as_ref(),
        &state.downloads,
    )
    .await?;
    {
        let database = state.database.lock().map_err(|error| error.to_string())?;
        database.upsert_song(&song)?;
        database.save_download(&song, &result.path)?;
    }
    app.asset_protocol_scope()
        .allow_file(&result.path)
        .map_err(|error| error.to_string())?;
    Ok(result)
}

#[tauri::command]
fn cancel_download(state: State<'_, AppState>, song_id: String) -> Result<bool, String> {
    state.downloads.cancel(&song_id)
}

#[tauri::command]
fn list_downloaded_songs(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<Song>, String> {
    let directory = get_download_directory(app.clone(), state.clone())?;
    let database = state.database.lock().map_err(|error| error.to_string())?;
    let mut songs = database.list_downloads()?;
    songs.retain(|song| {
        song.local_path
            .as_deref()
            .is_some_and(|path| std::path::Path::new(path).is_file())
    });
    let mut known_paths = songs
        .iter()
        .filter_map(|song| song.local_path.as_deref())
        .map(|path| path.to_lowercase())
        .collect::<std::collections::HashSet<_>>();
    for entry in WalkDir::new(&directory)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file())
    {
        let path = entry.path();
        if !path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("mp3"))
        {
            continue;
        }
        let path_string = path.to_string_lossy().into_owned();
        if !known_paths.insert(path_string.to_lowercase()) {
            continue;
        }
        let stem = path
            .file_stem()
            .and_then(|value| value.to_str())
            .unwrap_or("Local song");
        let youtube_id = stem
            .rsplit_once('[')
            .and_then(|(_, suffix)| suffix.strip_suffix(']'))
            .filter(|value| {
                value.len() == 11
                    && value.chars().all(|character| {
                        character.is_ascii_alphanumeric() || matches!(character, '-' | '_')
                    })
            });
        let mut song = youtube_id
            .and_then(|id| database.get_song(id).ok().flatten())
            .unwrap_or_else(|| {
                let hash = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .encode(Sha256::digest(path_string.as_bytes()));
                Song {
                    id: hash[..11].to_string(),
                    title: stem.to_string(),
                    artist: "Local music".into(),
                    webpage_url: String::new(),
                    ..Song::default()
                }
            });
        song.local_path = Some(path_string);
        songs.push(song);
    }
    drop(database);
    songs.sort_by(|left, right| left.title.to_lowercase().cmp(&right.title.to_lowercase()));
    for song in &songs {
        if let Some(path) = &song.local_path {
            app.asset_protocol_scope()
                .allow_file(path)
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(songs)
}

#[tauri::command]
fn delete_downloaded_song(state: State<'_, AppState>, song_id: String) -> Result<(), String> {
    let path = state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .delete_download(&song_id)?;
    if let Some(path) = path {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Could not delete the MP3: {error}")),
        }
    }
    Ok(())
}

#[tauri::command]
fn get_youtube_oauth_config(state: State<'_, AppState>) -> Result<OAuthConfig, String> {
    let database = state.database.lock().map_err(|error| error.to_string())?;
    Ok(OAuthConfig {
        client_id: database
            .get_setting("youtube_client_id")?
            .unwrap_or_default(),
        client_secret: database
            .get_setting("youtube_client_secret")?
            .unwrap_or_default(),
    })
}

#[tauri::command]
fn save_youtube_oauth_config(
    state: State<'_, AppState>,
    config: OAuthConfig,
) -> Result<(), String> {
    let client_id = config.client_id.trim();
    let client_secret = config.client_secret.trim();
    if client_id.is_empty() || client_secret.is_empty() {
        return Err("Enter both values from a Google Desktop OAuth client.".into());
    }
    let database = state.database.lock().map_err(|error| error.to_string())?;
    database.set_setting("youtube_client_id", client_id)?;
    database.set_setting("youtube_client_secret", client_secret)?;
    database.set_setting("youtube_tokens", "")?;
    database.set_setting("youtube_account_name", "")?;
    Ok(())
}

#[tauri::command]
fn youtube_auth_status(state: State<'_, AppState>) -> Result<YouTubeAuthStatus, String> {
    let database = state.database.lock().map_err(|error| error.to_string())?;
    let configured = database
        .get_setting("youtube_client_id")?
        .is_some_and(|value| !value.is_empty())
        && database
            .get_setting("youtube_client_secret")?
            .is_some_and(|value| !value.is_empty());
    let connected = database
        .get_setting("youtube_tokens")?
        .and_then(|value| serde_json::from_str::<youtube_account::OAuthTokens>(&value).ok())
        .is_some();
    let account_name = database
        .get_setting("youtube_account_name")?
        .filter(|value| !value.is_empty());
    Ok(YouTubeAuthStatus {
        configured,
        connected,
        account_name,
        message: if connected {
            "YouTube playlists are connected.".into()
        } else if configured {
            "OAuth is configured. Sign in to YouTube.".into()
        } else {
            "Add Google Desktop OAuth credentials to connect.".into()
        },
    })
}

#[tauri::command]
async fn connect_youtube(state: State<'_, AppState>) -> Result<YouTubeAuthStatus, String> {
    let config = get_youtube_oauth_config(state.clone())?;
    if config.client_id.is_empty() || config.client_secret.is_empty() {
        return Err("Save Google OAuth credentials first.".into());
    }
    let (tokens, account_name) =
        youtube_account::authorize(&config.client_id, &config.client_secret).await?;
    {
        let database = state.database.lock().map_err(|error| error.to_string())?;
        database.set_setting(
            "youtube_tokens",
            &serde_json::to_string(&tokens).map_err(|error| error.to_string())?,
        )?;
        database.set_setting(
            "youtube_account_name",
            account_name.as_deref().unwrap_or("YouTube account"),
        )?;
    }
    youtube_auth_status(state)
}

#[tauri::command]
fn disconnect_youtube(state: State<'_, AppState>) -> Result<YouTubeAuthStatus, String> {
    {
        let database = state.database.lock().map_err(|error| error.to_string())?;
        database.set_setting("youtube_tokens", "")?;
        database.set_setting("youtube_account_name", "")?;
    }
    youtube_auth_status(state)
}

async fn youtube_access_token(state: &State<'_, AppState>) -> Result<String, String> {
    let (config, tokens) = {
        let database = state.database.lock().map_err(|error| error.to_string())?;
        let config = OAuthConfig {
            client_id: database
                .get_setting("youtube_client_id")?
                .unwrap_or_default(),
            client_secret: database
                .get_setting("youtube_client_secret")?
                .unwrap_or_default(),
        };
        let tokens = database
            .get_setting("youtube_tokens")?
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "Connect a YouTube account in Settings first.".to_string())
            .and_then(|value| serde_json::from_str(&value).map_err(|error| error.to_string()))?;
        (config, tokens)
    };
    let tokens: youtube_account::OAuthTokens = tokens;
    if tokens.expires_at > chrono::Utc::now() {
        return Ok(tokens.access_token);
    }
    let refreshed = youtube_account::refresh(
        &config.client_id,
        &config.client_secret,
        &tokens.refresh_token,
    )
    .await?;
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .set_setting(
            "youtube_tokens",
            &serde_json::to_string(&refreshed).map_err(|error| error.to_string())?,
        )?;
    Ok(refreshed.access_token)
}

#[tauri::command]
fn list_playlists(state: State<'_, AppState>) -> Result<Vec<Playlist>, String> {
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .list_playlists()
}

#[tauri::command]
fn list_playlist_tracks(state: State<'_, AppState>, playlist_id: i64) -> Result<Vec<Song>, String> {
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .list_playlist_tracks(playlist_id)
}

#[tauri::command]
async fn create_youtube_playlist(
    state: State<'_, AppState>,
    name: String,
    privacy: String,
) -> Result<Playlist, String> {
    let name = name.trim();
    if name.is_empty() || name.len() > 150 {
        return Err("Playlist names must be between 1 and 150 characters.".into());
    }
    if !matches!(privacy.as_str(), "public" | "private" | "unlisted") {
        return Err("Choose public, private, or unlisted visibility.".into());
    }
    let access_token = youtube_access_token(&state).await?;
    let youtube_id = youtube_account::create_playlist(&access_token, name, &privacy).await?;
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .create_playlist(name, &privacy, &youtube_id)
}

#[tauri::command]
async fn add_song_to_playlist(
    state: State<'_, AppState>,
    playlist_id: i64,
    song: Song,
) -> Result<(), String> {
    let playlist = state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .get_playlist(playlist_id)?
        .ok_or_else(|| "That playlist no longer exists.".to_string())?;
    if !extras::is_local(&playlist) && song.webpage_url.is_empty() {
        return Err(
            "This local MP3 is not linked to a YouTube video and cannot be added to YouTube."
                .into(),
        );
    }
    if state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .playlist_item_id(playlist_id, &song.id)?
        .is_some()
    {
        return Err("That song is already in this playlist.".into());
    }
    if extras::is_local(&playlist) {
        return state
            .database
            .lock()
            .map_err(|error| error.to_string())?
            .add_to_playlist(playlist_id, &song, "");
    }
    let access_token = youtube_access_token(&state).await?;
    let youtube_item_id =
        youtube_account::add_video(&access_token, &playlist.youtube_playlist_id, &song.id).await?;
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .add_to_playlist(playlist_id, &song, &youtube_item_id)
}

#[tauri::command]
async fn remove_song_from_playlist(
    state: State<'_, AppState>,
    playlist_id: i64,
    song_id: String,
) -> Result<(), String> {
    let (playlist, saved_item_id) = {
        let database = state.database.lock().map_err(|error| error.to_string())?;
        let playlist = database
            .get_playlist(playlist_id)?
            .ok_or_else(|| "That playlist no longer exists.".to_string())?;
        let item_id = database
            .playlist_item_id(playlist_id, &song_id)?
            .unwrap_or_default();
        (playlist, item_id)
    };
    if extras::is_local(&playlist) {
        return state
            .database
            .lock()
            .map_err(|error| error.to_string())?
            .remove_from_playlist(playlist_id, &song_id);
    }
    let access_token = youtube_access_token(&state).await?;
    let item_id = if saved_item_id.is_empty() {
        youtube_account::find_playlist_item(&access_token, &playlist.youtube_playlist_id, &song_id)
            .await?
            .ok_or_else(|| "The song was not found in the YouTube playlist.".to_string())?
    } else {
        saved_item_id
    };
    youtube_account::delete_playlist_item(&access_token, &item_id).await?;
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .remove_from_playlist(playlist_id, &song_id)
}

#[tauri::command]
async fn delete_youtube_playlist(
    state: State<'_, AppState>,
    playlist_id: i64,
) -> Result<(), String> {
    let playlist = state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .get_playlist(playlist_id)?
        .ok_or_else(|| "That playlist no longer exists.".to_string())?;
    if !extras::is_local(&playlist) {
        let access_token = youtube_access_token(&state).await?;
        youtube_account::delete_playlist(&access_token, &playlist.youtube_playlist_id).await?;
    }
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .delete_playlist(playlist_id)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Both of rustls's crypto backends end up compiled in, so it can't pick
    // one by itself; without this the Discord voice connection panics.
    let _ = rustls::crypto::ring::default_provider().install_default();
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .register_asynchronous_uri_scheme_protocol("ftstream", |_context, request, responder| {
            tauri::async_runtime::spawn(async move {
                responder.respond(relay::handle(request).await);
            });
        })
        .setup(|app| {
            // Logs go to the console and to FeatherTune's log folder, so
            // problems in the installed app can be looked into afterwards.
            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(log::LevelFilter::Info)
                    .level_for("serenity", log::LevelFilter::Warn)
                    .level_for("songbird", log::LevelFilter::Info)
                    .level_for("tracing", log::LevelFilter::Warn)
                    .max_file_size(2_000_000)
                    .build(),
            )?;
            let database_path = app.path().app_data_dir()?.join("feathertune.sqlite3");
            let database = Database::open(&database_path)
                .map_err(|error| std::io::Error::other(format!("Database error: {error}")))?;
            app.manage(AppState {
                database: Mutex::new(database),
                downloads: youtube::DownloadManager::default(),
            });
            app.manage(discord::Discord::default());
            discord::resume_on_launch(app.handle());
            discord::listen_for_tabs(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            search_youtube,
            resolve_stream,
            song_chapters,
            save_feedback,
            record_listen,
            list_tracks,
            save_queue,
            load_queue,
            set_setting,
            get_setting,
            get_recommendations,
            playback_tool_status,
            update_playback_tool,
            get_download_directory,
            set_download_directory,
            download_song,
            cancel_download,
            list_downloaded_songs,
            delete_downloaded_song,
            get_youtube_oauth_config,
            save_youtube_oauth_config,
            youtube_auth_status,
            connect_youtube,
            disconnect_youtube,
            list_playlists,
            list_playlist_tracks,
            create_youtube_playlist,
            add_song_to_playlist,
            remove_song_from_playlist,
            delete_youtube_playlist,
            extras::get_radio,
            extras::artist_overview,
            extras::create_local_playlist,
            extras::rename_playlist,
            extras::move_playlist_track,
            extras::preview_import,
            extras::import_playlist,
            extras::cancel_import,
            discord::discord_status,
            discord::discord_connect,
            discord::discord_disconnect,
            discord::discord_forget,
            discord::discord_join,
            discord::discord_leave,
            discord::discord_end_tab,
            discord::discord_sync,
            discord::discord_set_volume,
            discord::discord_set_room,
            discord::open_room_link,
            discord::discord_open_invite,
            discord::discord_open_portal,
        ])
        .run(tauri::generate_context!())
        .expect("error while running FeatherTune");
}
