//! Autoplay radio, artist pages, playlists stored on this PC, and importing.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::importer::{self, ImportPreview, ImportTrack, Source};
use crate::models::{Playlist, RecommendationSeed, Song};
use crate::{playback_cookie_source, recommend, youtube, youtube_access_token, AppState};

/// Playlists stored only on this PC carry this prefix instead of a YouTube ID.
pub const LOCAL_PREFIX: &str = "local:";

pub fn is_local(playlist: &Playlist) -> bool {
    playlist.youtube_playlist_id.starts_with(LOCAL_PREFIX)
}

static IMPORT_CANCELLED: AtomicBool = AtomicBool::new(false);

/// Strips "(Official Video)", "[4K]" and the like so searches stay focused.
fn core_title(title: &str) -> String {
    let mut output = String::new();
    let mut depth = 0usize;
    for character in title.chars() {
        match character {
            '(' | '[' => depth += 1,
            ')' | ']' => depth = depth.saturating_sub(1),
            _ if depth == 0 => output.push(character),
            _ => {}
        }
    }
    let output = output.split('|').next().unwrap_or_default();
    output.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// "Formstate - Topic" and "FormstateVEVO" are the same artist as "Formstate".
fn artist_key(name: &str) -> String {
    let lower = name.trim().to_lowercase();
    let lower = lower.strip_suffix(" - topic").unwrap_or(&lower);
    let lower = lower.strip_suffix("vevo").unwrap_or(lower);
    lower.trim().to_string()
}

/// Words that mark a video about music rather than music itself.
const NOT_MUSIC: &[&str] = &[
    "reaction", "reacts", "reacting", "react to", "review", "interview", "podcast",
    "tutorial", "lesson", "how to", "explained", "unboxing", "documentary", "vlog",
    "first time hearing", "breakdown", "analysis",
];

/// True when a radio candidate is a song (or mix) worth queueing next to `seed_artist`.
fn plays_as_radio(song: &Song, seed_artist: &str) -> bool {
    let title = song.title.to_lowercase();
    if NOT_MUSIC.iter().any(|word| {
        title
            .match_indices(word)
            .any(|(at, _)| !title[..at].ends_with(|c: char| c.is_alphanumeric()))
    }) {
        return false;
    }
    // A video titled only with an artist's name is usually about them.
    let core = artist_key(&core_title(&song.title));
    if core == artist_key(seed_artist) || core == artist_key(&song.artist) {
        return false;
    }
    song.duration.is_none_or(|seconds| seconds >= 60.0)
}

/// Channel names that belong to stations, shops and tutorials, not artists.
const NOT_ARTISTS: &[&str] = &[
    "radio", "tips", "tutorial", "insider", "news", "magazine", "academy", "podcast",
    "react", "pedals", "official charts", "billboard", "genius", "lyrics", "karaoke",
    "movieclips", "collection", "cartoon", "compilation", "soundtrack", "trailer",
];

/// Artists that turn up next to `artist` in music search results, most
/// likely first. YouTube's auto-generated "- Topic" channels and
/// "Artist - Title" uploads are the strongest signals; a name has to score
/// at least twice the weight of a single plain sighting to be shown.
fn related_artists<'a>(results: impl Iterator<Item = &'a Song>, artist: &str) -> Vec<String> {
    let key = artist_key(artist);
    let mut scores: Vec<(String, String, f64)> = Vec::new();
    let mut add = |name: &str, weight: f64| {
        let name = name.trim().trim_matches(|c: char| c == '"' || c == '\'');
        let display = name.strip_suffix(" - Topic").unwrap_or(name).trim();
        let display = display.strip_prefix("Official ").unwrap_or(display).trim();
        let other = artist_key(display);
        if other.is_empty()
            || other.len() > 40
            || other == key
            || other.contains(&key)
            || key.contains(&other)
            || other.contains("various")
            || NOT_ARTISTS.iter().any(|word| other.contains(word))
        {
            return;
        }
        match scores.iter_mut().find(|(existing, _, _)| *existing == other) {
            Some(entry) => entry.2 += weight,
            None => scores.push((other, display.to_string(), weight)),
        }
    };
    for song in results {
        if !plays_as_radio(song, artist) {
            continue;
        }
        let channel = song.artist.trim();
        let weight = if channel.ends_with(" - Topic") || channel.to_lowercase().ends_with("vevo") {
            2.0
        } else {
            1.0
        };
        add(channel, weight);
        // "Artist - Title" uploads name the performer even on fan channels.
        if let Some((performer, _)) = core_title(&song.title).split_once(" - ") {
            if !performer.contains(['|', '/', ':']) && performer.split_whitespace().count() <= 4 {
                add(performer, 1.0);
            }
        }
    }
    // Stable sort: equal scores keep the order in which they were found.
    scores.sort_by(|left, right| right.2.total_cmp(&left.2));
    scores
        .into_iter()
        .filter(|(_, _, score)| *score >= 2.0)
        .take(10)
        .map(|(_, display, _)| display)
        .collect()
}

async fn search_many(
    app: &AppHandle,
    queries: Vec<(String, String, f64)>,
    limit: usize,
    cookie_source: Option<&youtube::CookieSource>,
) -> Vec<(Song, String, f64)> {
    let searches = queries.into_iter().map(|(query, reason, weight)| async move {
        youtube::search(app, &query, limit, 0, cookie_source)
            .await
            .map(|songs| {
                songs
                    .into_iter()
                    .map(|song| (song, reason.clone(), weight))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    });
    let mut candidates = Vec::new();
    for batch in join_all(searches).await {
        candidates.extend(batch);
    }
    candidates
}

/// Runs futures at the same time and returns their results in order.
async fn join_all<F: std::future::Future>(futures: impl IntoIterator<Item = F>) -> Vec<F::Output> {
    let futures = futures.into_iter().map(Box::pin).collect::<Vec<_>>();
    let mut pending = futures
        .into_iter()
        .enumerate()
        .map(|(index, future)| (index, Some(future)))
        .collect::<Vec<_>>();
    let mut outputs: Vec<Option<F::Output>> = (0..pending.len()).map(|_| None).collect();
    std::future::poll_fn(|context| {
        let mut done = true;
        for (index, slot) in pending.iter_mut() {
            if let Some(future) = slot {
                match future.as_mut().poll(context) {
                    std::task::Poll::Ready(output) => {
                        outputs[*index] = Some(output);
                        *slot = None;
                    }
                    std::task::Poll::Pending => done = false,
                }
            }
        }
        if done {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    })
    .await;
    outputs.into_iter().flatten().collect()
}

/// Songs like `seed`, for continuing playback when the queue runs out.
#[tauri::command]
pub async fn get_radio(
    app: AppHandle,
    state: State<'_, AppState>,
    seed: Song,
    exclude_ids: Vec<String>,
) -> Result<Vec<Song>, String> {
    let profile = state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .recommendation_profile()?;
    let cookie_source = playback_cookie_source(&state)?;
    let artist = seed.artist.trim();
    let title = core_title(&seed.title);
    let mut queries = vec![
        (
            format!("{artist} {title} similar songs"),
            format!("Because you played {title}"),
            3.0,
        ),
        (
            format!("{artist} mix"),
            format!("More like {artist}"),
            2.5,
        ),
        (
            format!("artists like {artist}"),
            format!("Fans of {artist} also play this"),
            2.0,
        ),
    ];
    if let Some(RecommendationSeed { query, reason, .. }) = profile.seeds.first() {
        queries.push((query.clone(), reason.clone(), 1.0));
    }

    let exclude = exclude_ids.into_iter().collect::<HashSet<_>>();
    let candidates = search_many(&app, queries, 10, cookie_source.as_ref())
        .await
        .into_iter()
        .filter(|(song, _, _)| {
            song.id != seed.id && !exclude.contains(&song.id) && plays_as_radio(song, artist)
        })
        .collect::<Vec<_>>();
    let database = state.database.lock().map_err(|error| error.to_string())?;
    let candidates = candidates
        .into_iter()
        .map(|(song, reason, weight)| {
            database
                .merge_library_data(song)
                .map(|song| (song, reason, weight))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(recommend::rank(candidates, &profile, 10)
        .into_iter()
        .map(|suggestion| suggestion.song)
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtistOverview {
    pub name: String,
    pub library: Vec<Song>,
    pub popular: Vec<Song>,
    pub related: Vec<String>,
}

#[tauri::command]
pub async fn artist_overview(
    app: AppHandle,
    state: State<'_, AppState>,
    artist: String,
) -> Result<ArtistOverview, String> {
    let name = artist.trim().to_string();
    if name.is_empty() || name.len() > 120 {
        return Err("Choose an artist to open.".into());
    }
    let cookie_source = playback_cookie_source(&state)?;
    let key = artist_key(&name);
    let [popular, similar, mixes] = <[Vec<Song>; 3]>::try_from(
        join_all([
            youtube::search(&app, &name, 25, 0, cookie_source.as_ref()),
            youtube::search(&app, &format!("{name} similar artists"), 20, 0, cookie_source.as_ref()),
            youtube::search(&app, &format!("{name} mix"), 20, 0, cookie_source.as_ref()),
        ])
        .await
        .into_iter()
        .map(Result::unwrap_or_default)
        .collect::<Vec<_>>(),
    )
    .map_err(|_| "The artist search did not finish.".to_string())?;

    // Prefer uploads from the artist's own channels, then fill with the rest.
    let (own, others): (Vec<_>, Vec<_>) = popular
        .into_iter()
        .filter(|song| !song.hidden && !song.disliked)
        .partition(|song| artist_key(&song.artist) == key);
    let others_for_related = others.clone();
    let mut popular = own;
    if popular.len() < 8 {
        popular.extend(others.into_iter().take(12 - popular.len()));
    }

    let related = related_artists(similar.iter().chain(&mixes).chain(&others_for_related), &name);

    let database = state.database.lock().map_err(|error| error.to_string())?;
    let mut library = database.list_artist_tracks(&name)?;
    if library.is_empty() && key != name.to_lowercase() {
        // Opened from "Artist - Topic": look up the plain name too.
        library = database.list_artist_tracks(&key)?;
    }
    let popular = popular
        .into_iter()
        .map(|song| database.merge_library_data(song))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ArtistOverview {
        name,
        library,
        popular,
        related,
    })
}

#[tauri::command]
pub fn create_local_playlist(state: State<'_, AppState>, name: String) -> Result<Playlist, String> {
    let name = name.trim();
    if name.is_empty() || name.len() > 150 {
        return Err("Playlist names must be between 1 and 150 characters.".into());
    }
    let id = format!(
        "{LOCAL_PREFIX}{}-{:08x}",
        chrono::Utc::now().timestamp_millis(),
        rand::random::<u32>()
    );
    state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .create_playlist(name, "local", &id)
}

#[tauri::command]
pub fn rename_playlist(
    state: State<'_, AppState>,
    playlist_id: i64,
    name: String,
) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() || name.len() > 150 {
        return Err("Playlist names must be between 1 and 150 characters.".into());
    }
    let database = state.database.lock().map_err(|error| error.to_string())?;
    let playlist = database
        .get_playlist(playlist_id)?
        .ok_or_else(|| "That playlist no longer exists.".to_string())?;
    if !is_local(&playlist) {
        return Err("Rename YouTube playlists on YouTube.".into());
    }
    database.rename_playlist(playlist_id, name)
}

#[tauri::command]
pub async fn move_playlist_track(
    state: State<'_, AppState>,
    playlist_id: i64,
    song_id: String,
    to_index: usize,
) -> Result<(), String> {
    let (playlist, item_id) = {
        let mut database = state.database.lock().map_err(|error| error.to_string())?;
        let playlist = database
            .get_playlist(playlist_id)?
            .ok_or_else(|| "That playlist no longer exists.".to_string())?;
        let item_id = database.move_playlist_track(playlist_id, &song_id, to_index)?;
        (playlist, item_id)
    };
    if is_local(&playlist) {
        return Ok(());
    }
    let access_token = youtube_access_token(&state).await?;
    let item_id = if item_id.is_empty() {
        crate::youtube_account::find_playlist_item(
            &access_token,
            &playlist.youtube_playlist_id,
            &song_id,
        )
        .await?
        .ok_or_else(|| "The song was not found in the YouTube playlist.".to_string())?
    } else {
        item_id
    };
    crate::youtube_account::move_playlist_item(
        &access_token,
        &item_id,
        &playlist.youtube_playlist_id,
        &song_id,
        to_index,
    )
    .await
}

#[tauri::command]
pub async fn preview_import(
    app: AppHandle,
    state: State<'_, AppState>,
    source: String,
) -> Result<ImportPreview, String> {
    if source.len() > 2_000_000 {
        return Err("That list is too long to import at once.".into());
    }
    match importer::classify(&source)? {
        Source::Spotify { kind, id } => {
            let (name, tracks) = importer::spotify_tracks(kind, &id).await?;
            Ok(ImportPreview {
                name,
                source: "Spotify".into(),
                tracks,
                songs: Vec::new(),
            })
        }
        Source::YouTubePlaylist(url) => {
            let cookie_source = playback_cookie_source(&state)?;
            let (name, songs) =
                youtube::playlist_songs(&app, &url, cookie_source.as_ref()).await?;
            if songs.is_empty() {
                return Err("That YouTube playlist is empty or private.".into());
            }
            Ok(ImportPreview {
                name,
                source: "YouTube".into(),
                tracks: Vec::new(),
                songs,
            })
        }
        Source::Text(text) => {
            let tracks = importer::parse_text(&text);
            if tracks.is_empty() {
                return Err("No songs were found in that text.".into());
            }
            Ok(ImportPreview {
                name: "Imported playlist".into(),
                source: "list".into(),
                tracks,
                songs: Vec::new(),
            })
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportProgress {
    done: usize,
    total: usize,
    current: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub playlist: Playlist,
    pub added: usize,
    pub missing: Vec<ImportTrack>,
    pub cancelled: bool,
}

/// Finds each song on YouTube (four at a time) and saves the matches as a
/// playlist on this PC, in the original order.
#[tauri::command]
pub async fn import_playlist(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    tracks: Vec<ImportTrack>,
    songs: Vec<Song>,
) -> Result<ImportResult, String> {
    if tracks.len() + songs.len() > 2_000 {
        return Err("Import at most 2,000 songs at a time.".into());
    }
    IMPORT_CANCELLED.store(false, Ordering::SeqCst);
    let playlist = create_local_playlist(state.clone(), name)?;
    let cookie_source = playback_cookie_source(&state)?;
    let total = tracks.len() + songs.len();
    let mut matched = songs.into_iter().map(Some).collect::<Vec<_>>();
    let mut missing = Vec::new();
    let mut done = matched.len();

    for batch in tracks.chunks(4) {
        if IMPORT_CANCELLED.load(Ordering::SeqCst) {
            break;
        }
        let _ = app.emit(
            "import-progress",
            ImportProgress {
                done,
                total,
                current: importer::search_query(&batch[0]),
            },
        );
        let results = join_all(batch.iter().map(|track| {
            let app = &app;
            let cookie_source = cookie_source.as_ref();
            async move {
                youtube::search(app, &importer::search_query(track), 5, 0, cookie_source)
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .map(|song| (importer::match_score(track, &song), song))
                    .filter(|(score, _)| *score >= 2.5)
                    .max_by(|left, right| left.0.total_cmp(&right.0))
                    .map(|(_, song)| song)
            }
        }))
        .await;
        for (track, result) in batch.iter().zip(results) {
            if result.is_none() {
                missing.push(track.clone());
            }
            matched.push(result);
        }
        done += batch.len();
    }

    let mut seen = HashSet::new();
    let mut added = 0;
    {
        let database = state.database.lock().map_err(|error| error.to_string())?;
        for song in matched.into_iter().flatten() {
            if seen.insert(song.id.clone()) {
                database.add_to_playlist(playlist.id, &song, "")?;
                added += 1;
            }
        }
    }
    let _ = app.emit(
        "import-progress",
        ImportProgress {
            done: total,
            total,
            current: String::new(),
        },
    );
    let playlist = state
        .database
        .lock()
        .map_err(|error| error.to_string())?
        .get_playlist(playlist.id)?
        .unwrap_or(playlist);
    Ok(ImportResult {
        playlist,
        added,
        missing,
        cancelled: IMPORT_CANCELLED.load(Ordering::SeqCst),
    })
}

#[tauri::command]
pub fn cancel_import() {
    IMPORT_CANCELLED.store(true, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_titles_and_artist_names() {
        assert_eq!(
            core_title("Daft Punk - One More Time (Official Video) [HD] | Remastered"),
            "Daft Punk - One More Time"
        );
        assert_eq!(artist_key("Formstate - Topic"), "formstate");
        assert_eq!(artist_key("FormstateVEVO"), "formstate");
    }

    #[test]
    fn radio_skips_videos_about_music() {
        let video = |title: &str, artist: &str, duration: f64| Song {
            title: title.into(),
            artist: artist.into(),
            duration: Some(duration),
            ..Song::default()
        };
        assert!(plays_as_radio(&video("PS1 Liquid D&B Mix - Jazzy, Y2K", "Ambient4life", 3600.0), "Shredward"));
        assert!(plays_as_radio(&video("Breakaway", "Kelly Clarkson", 230.0), "Shredward"));
        assert!(!plays_as_radio(&video("Jared Dines \"Core Theater\" // Metal Reaction", "Ohrion Reacts", 900.0), "Shredward"));
        assert!(!plays_as_radio(&video("Shredward", "EricRoennecke", 300.0), "Shredward"));
        assert!(!plays_as_radio(&video("Album Review: Thing", "Critic", 600.0), "Shredward"));
        assert!(!plays_as_radio(&video("Intro jingle", "Someone", 12.0), "Shredward"));
    }

    #[test]
    fn related_artists_prefer_artist_channels() {
        let video = |title: &str, artist: &str| Song {
            title: title.into(),
            artist: artist.into(),
            duration: Some(240.0),
            ..Song::default()
        };
        let results = vec![
            video("Ocean Drive", "Formstate. - Topic"),
            video("Top 10 synth tips", "EDM Tips"),
            video("Live from Maida Vale", "BBC Radio 1"),
            video("Estuera - Glass Rain", "Some Fan Channel"),
            video("Estuera - Low Tide", "Another Fan"),
            video("Phasera - Emerald Paradise", "Phasera"),
            video("Once", "Lonely Upload"),
            video("Paint The Town Red", "Official Saweetie"),
            video("Best Friend", "Saweetie - Topic"),
            video("Creed III - Final Fight", "Movieclips"),
            video("Creed II - Training", "Movieclips"),
        ];
        assert_eq!(
            related_artists(results.iter(), "Phasera"),
            vec!["Saweetie", "Formstate.", "Estuera"]
        );
    }

    #[test]
    fn join_all_keeps_order() {
        let results = tauri::async_runtime::block_on(join_all([
            Box::pin(async { 1 }) as std::pin::Pin<Box<dyn std::future::Future<Output = i32>>>,
            Box::pin(async { 2 }),
        ]));
        assert_eq!(results, vec![1, 2]);
    }
}
