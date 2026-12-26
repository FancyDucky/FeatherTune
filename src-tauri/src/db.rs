use std::collections::HashMap;
use std::fs;
use std::path::Path;

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::models::{
    Chapter, FeedbackUpdate, Playlist, PreferenceProfile, QueueState, RecommendationSeed, Song,
};

pub struct Database {
    connection: Connection,
}

impl Database {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
        {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }

        let connection = Connection::open(path).map_err(|error| error.to_string())?;
        connection
            .execute_batch(
                "
                PRAGMA journal_mode = WAL;
                PRAGMA foreign_keys = ON;

                CREATE TABLE IF NOT EXISTS tracks (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    thumbnail TEXT,
                    duration REAL,
                    webpage_url TEXT NOT NULL,
                    genres TEXT NOT NULL DEFAULT '[]',
                    rating INTEGER,
                    favorite INTEGER NOT NULL DEFAULT 0,
                    play_count INTEGER NOT NULL DEFAULT 0,
                    skip_count INTEGER NOT NULL DEFAULT 0,
                    completed_count INTEGER NOT NULL DEFAULT 0,
                    last_played_at TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS queue_state (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    items TEXT NOT NULL,
                    current_index INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS playlists (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    privacy TEXT NOT NULL,
                    youtube_playlist_id TEXT NOT NULL UNIQUE,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS playlist_tracks (
                    playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
                    track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
                    position INTEGER NOT NULL,
                    youtube_item_id TEXT NOT NULL DEFAULT '',
                    added_at TEXT NOT NULL,
                    PRIMARY KEY (playlist_id, track_id)
                );

                CREATE TABLE IF NOT EXISTS downloads (
                    song_id TEXT PRIMARY KEY,
                    path TEXT NOT NULL UNIQUE,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    thumbnail TEXT,
                    duration REAL,
                    downloaded_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS chapters (
                    song_id TEXT PRIMARY KEY,
                    items TEXT NOT NULL
                );
                ",
            )
            .map_err(|error| error.to_string())?;
        // Existing 0.3 databases predate the remote playlist-item ID.
        let _ = connection.execute(
            "ALTER TABLE playlist_tracks ADD COLUMN youtube_item_id TEXT NOT NULL DEFAULT ''",
            [],
        );
        let _ = connection.execute(
            "ALTER TABLE tracks ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0",
            [],
        );
        let _ = connection.execute(
            "ALTER TABLE tracks ADD COLUMN disliked INTEGER NOT NULL DEFAULT 0",
            [],
        );

        Ok(Self { connection })
    }

    pub fn upsert_song(&self, song: &Song) -> Result<(), String> {
        self.connection
            .execute(
                "
                INSERT INTO tracks (
                    id, title, artist, thumbnail, duration, webpage_url, genres,
                    rating, favorite, play_count, skip_count, last_played_at, created_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    artist = excluded.artist,
                    thumbnail = COALESCE(excluded.thumbnail, tracks.thumbnail),
                    duration = COALESCE(excluded.duration, tracks.duration),
                    webpage_url = excluded.webpage_url
                ",
                params![
                    song.id,
                    song.title,
                    song.artist,
                    song.thumbnail,
                    song.duration,
                    song.webpage_url,
                    serde_json::to_string(&song.genres).unwrap_or_else(|_| "[]".into()),
                    song.rating,
                    song.favorite as i64,
                    song.play_count,
                    song.skip_count,
                    song.last_played_at,
                    Utc::now().to_rfc3339(),
                ],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn merge_library_data(&self, mut song: Song) -> Result<Song, String> {
        if let Some(saved) = self.get_song(&song.id)? {
            song.genres = saved.genres;
            song.rating = saved.rating;
            song.favorite = saved.favorite;
            song.play_count = saved.play_count;
            song.skip_count = saved.skip_count;
            song.last_played_at = saved.last_played_at;
            song.hidden = saved.hidden;
            song.disliked = saved.disliked;
        }
        Ok(song)
    }

    pub fn get_song(&self, id: &str) -> Result<Option<Song>, String> {
        self.connection
            .query_row(
                "SELECT id, title, artist, thumbnail, duration, webpage_url, genres,
                        rating, favorite, play_count, skip_count, last_played_at,
                        hidden, disliked
                 FROM tracks WHERE id = ?1",
                [id],
                song_from_row,
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    pub fn save_feedback(&self, update: &FeedbackUpdate) -> Result<Song, String> {
        self.upsert_song(&update.song)?;
        let disliked = update.disliked.unwrap_or(update.song.disliked);
        let hidden = update.hidden.unwrap_or(update.song.hidden);
        let favorite = if disliked { false } else { update.favorite };
        let rating = if disliked {
            Some(1)
        } else {
            update.rating.map(|value| value.clamp(1, 5))
        };
        let genres = cleaned_genres(&update.genres);
        self.connection
            .execute(
                "UPDATE tracks SET rating = ?2, favorite = ?3, genres = ?4, hidden = ?5,
                        disliked = ?6
                 WHERE id = ?1",
                params![
                    update.song.id,
                    rating,
                    favorite as i64,
                    serde_json::to_string(&genres).unwrap_or_else(|_| "[]".into()),
                    hidden as i64,
                    disliked as i64,
                ],
            )
            .map_err(|error| error.to_string())?;
        self.get_song(&update.song.id)?
            .ok_or_else(|| "The song could not be saved.".into())
    }

    pub fn record_listen(&self, song: &Song, completed: bool, skipped: bool) -> Result<(), String> {
        self.upsert_song(song)?;
        self.connection
            .execute(
                "UPDATE tracks
                 SET play_count = play_count + 1,
                     completed_count = completed_count + ?2,
                     skip_count = skip_count + ?3,
                     last_played_at = ?4
                 WHERE id = ?1",
                params![
                    song.id,
                    completed as i64,
                    skipped as i64,
                    Utc::now().to_rfc3339(),
                ],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn list_tracks(&self, filter: &str) -> Result<Vec<Song>, String> {
        let (where_clause, order_clause) = match filter {
            "favorites" => ("WHERE favorite = 1", "ORDER BY title COLLATE NOCASE"),
            "history" => (
                "WHERE play_count > 0",
                "ORDER BY last_played_at DESC LIMIT 100",
            ),
            _ => (
                "WHERE favorite = 1 OR rating IS NOT NULL OR play_count > 0",
                "ORDER BY COALESCE(last_played_at, created_at) DESC",
            ),
        };
        let sql = format!(
            "SELECT id, title, artist, thumbnail, duration, webpage_url, genres,
                    rating, favorite, play_count, skip_count, last_played_at,
                    hidden, disliked
             FROM tracks {where_clause} {order_clause}"
        );
        let mut statement = self
            .connection
            .prepare(&sql)
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], song_from_row)
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    }

    pub fn save_queue(&self, queue: &QueueState) -> Result<(), String> {
        self.connection
            .execute(
                "INSERT INTO queue_state (id, items, current_index)
                 VALUES (1, ?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET items = excluded.items,
                     current_index = excluded.current_index",
                params![
                    serde_json::to_string(&queue.items).map_err(|error| error.to_string())?,
                    queue.current_index as i64,
                ],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn load_queue(&self) -> Result<QueueState, String> {
        let value: Option<(String, i64)> = self
            .connection
            .query_row(
                "SELECT items, current_index FROM queue_state WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        let Some((items, current_index)) = value else {
            return Ok(QueueState {
                items: Vec::new(),
                current_index: 0,
            });
        };
        Ok(QueueState {
            items: serde_json::from_str(&items).unwrap_or_default(),
            current_index: current_index.max(0) as usize,
        })
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        self.connection
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, String> {
        self.connection
            .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
                row.get(0)
            })
            .optional()
            .map_err(|error| error.to_string())
    }

    /// Remembers a song's chapters; an empty list means it has none.
    pub fn save_chapters(&self, song_id: &str, chapters: &[Chapter]) -> Result<(), String> {
        let items = serde_json::to_string(chapters).map_err(|error| error.to_string())?;
        self.connection
            .execute(
                "INSERT INTO chapters (song_id, items) VALUES (?1, ?2)
                 ON CONFLICT(song_id) DO UPDATE SET items = excluded.items",
                params![song_id, items],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    /// A song's chapters, or None when they were never looked up.
    pub fn get_chapters(&self, song_id: &str) -> Result<Option<Vec<Chapter>>, String> {
        let items: Option<String> = self
            .connection
            .query_row("SELECT items FROM chapters WHERE song_id = ?1", [song_id], |row| row.get(0))
            .optional()
            .map_err(|error| error.to_string())?;
        Ok(items.and_then(|items| serde_json::from_str(&items).ok()))
    }

    pub fn recommendation_profile(&self) -> Result<PreferenceProfile, String> {
        let tracks = self.list_tracks("all")?;
        let mut profile = PreferenceProfile::default();
        let mut genre_scores = HashMap::<String, f64>::new();

        for (position, song) in tracks.into_iter().enumerate() {
            let explicit = song.rating.map(|rating| rating as f64 - 3.0).unwrap_or(0.0);
            let positive = explicit + if song.favorite { 2.5 } else { 0.0 };
            let skip_penalty = (song.skip_count as f64 * 0.35).min(2.0);
            let completion_rate = if song.play_count > 0 {
                ((song.play_count - song.skip_count).max(0) as f64 / song.play_count as f64)
                    .clamp(0.0, 1.0)
            } else {
                0.5
            };
            let score =
                positive + (song.play_count as f64).ln_1p() * 0.35 + (completion_rate - 0.5)
                    - skip_penalty;

            if song.hidden {
                profile.hidden_ids.insert(song.id.clone());
            }
            if song.disliked || song.rating == Some(1) || (song.skip_count >= 3 && !song.favorite) {
                profile.disliked_ids.insert(song.id.clone());
                if song.disliked || song.rating == Some(1) {
                    *profile
                        .artist_scores
                        .entry(song.artist.to_lowercase())
                        .or_default() -= 2.5;
                    for genre in &song.genres {
                        *genre_scores.entry(genre.to_lowercase()).or_default() -= 1.5;
                    }
                }
            }
            if song.last_played_at.is_some() && position < 25 {
                profile.recent_ids.insert(song.id.clone());
            }
            if score > 0.25 && !song.disliked && !song.hidden && song.rating != Some(1) {
                *profile
                    .artist_scores
                    .entry(song.artist.to_lowercase())
                    .or_default() += score;
                for genre in &song.genres {
                    *genre_scores.entry(genre.to_lowercase()).or_default() += score;
                }
                profile.seeds.push(RecommendationSeed {
                    query: format!("{} music", song.artist),
                    reason: format!("Because you liked {}", song.artist),
                    weight: score,
                });
            }
        }

        profile.genre_scores = genre_scores;
        for (genre, score) in &profile.genre_scores {
            profile.seeds.push(RecommendationSeed {
                query: format!("{genre} music"),
                reason: format!("Matches your {genre} taste"),
                weight: *score,
            });
        }
        profile
            .seeds
            .sort_by(|left, right| right.weight.total_cmp(&left.weight));
        profile.seeds.truncate(4);
        if profile.seeds.is_empty() {
            profile.seeds.push(RecommendationSeed {
                query: "popular music".into(),
                reason: "A starting point for your taste profile".into(),
                weight: 0.0,
            });
        }
        Ok(profile)
    }

    pub fn create_playlist(
        &self,
        name: &str,
        privacy: &str,
        youtube_playlist_id: &str,
    ) -> Result<Playlist, String> {
        self.connection
            .execute(
                "INSERT INTO playlists (name, privacy, youtube_playlist_id, created_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![name, privacy, youtube_playlist_id, Utc::now().to_rfc3339()],
            )
            .map_err(|error| error.to_string())?;
        self.get_playlist(self.connection.last_insert_rowid())?
            .ok_or_else(|| "The playlist could not be saved.".into())
    }

    pub fn list_playlists(&self) -> Result<Vec<Playlist>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT p.id, p.name, p.privacy, p.youtube_playlist_id,
                        COUNT(pt.track_id), p.created_at
                 FROM playlists p
                 LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
                 GROUP BY p.id
                 ORDER BY p.created_at DESC",
            )
            .map_err(|error| error.to_string())?;
        let playlists = statement
            .query_map([], playlist_from_row)
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(playlists)
    }

    pub fn get_playlist(&self, id: i64) -> Result<Option<Playlist>, String> {
        self.connection
            .query_row(
                "SELECT p.id, p.name, p.privacy, p.youtube_playlist_id,
                        COUNT(pt.track_id), p.created_at
                 FROM playlists p
                 LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
                 WHERE p.id = ?1
                 GROUP BY p.id",
                [id],
                playlist_from_row,
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    pub fn add_to_playlist(
        &self,
        playlist_id: i64,
        song: &Song,
        youtube_item_id: &str,
    ) -> Result<(), String> {
        self.upsert_song(song)?;
        self.connection
            .execute(
                "INSERT OR IGNORE INTO playlist_tracks (
                    playlist_id, track_id, position, youtube_item_id, added_at
                 ) VALUES (
                    ?1, ?2,
                    COALESCE((SELECT MAX(position) + 1 FROM playlist_tracks WHERE playlist_id = ?1), 0),
                    ?3, ?4
                 )",
                params![
                    playlist_id,
                    song.id,
                    youtube_item_id,
                    Utc::now().to_rfc3339()
                ],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn playlist_item_id(
        &self,
        playlist_id: i64,
        track_id: &str,
    ) -> Result<Option<String>, String> {
        self.connection
            .query_row(
                "SELECT youtube_item_id FROM playlist_tracks
                 WHERE playlist_id = ?1 AND track_id = ?2",
                params![playlist_id, track_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())
    }

    pub fn remove_from_playlist(&self, playlist_id: i64, track_id: &str) -> Result<(), String> {
        self.connection
            .execute(
                "DELETE FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2",
                params![playlist_id, track_id],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn delete_playlist(&self, playlist_id: i64) -> Result<(), String> {
        self.connection
            .execute("DELETE FROM playlists WHERE id = ?1", [playlist_id])
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn list_playlist_tracks(&self, playlist_id: i64) -> Result<Vec<Song>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT t.id, t.title, t.artist, t.thumbnail, t.duration, t.webpage_url,
                        t.genres, t.rating, t.favorite, t.play_count, t.skip_count,
                        t.last_played_at, t.hidden, t.disliked, d.path
                 FROM playlist_tracks pt
                 JOIN tracks t ON t.id = pt.track_id
                 LEFT JOIN downloads d ON d.song_id = t.id
                 WHERE pt.playlist_id = ?1
                 ORDER BY pt.position",
            )
            .map_err(|error| error.to_string())?;
        let tracks = statement
            .query_map([playlist_id], |row| {
                let mut song = song_from_row(row)?;
                song.local_path = row.get(14)?;
                Ok(song)
            })
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(tracks)
    }

    /// Moves one song to `to_index` and renumbers the playlist from zero.
    /// Returns the song's YouTube playlist-item ID so the caller can sync it.
    pub fn move_playlist_track(
        &mut self,
        playlist_id: i64,
        track_id: &str,
        to_index: usize,
    ) -> Result<String, String> {
        let transaction = self
            .connection
            .transaction()
            .map_err(|error| error.to_string())?;
        let mut ids = {
            let mut statement = transaction
                .prepare(
                    "SELECT track_id FROM playlist_tracks
                     WHERE playlist_id = ?1 ORDER BY position",
                )
                .map_err(|error| error.to_string())?;
            let rows = statement
                .query_map([playlist_id], |row| row.get::<_, String>(0))
                .map_err(|error| error.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?
        };
        let from = ids
            .iter()
            .position(|id| id == track_id)
            .ok_or_else(|| "That song is no longer in this playlist.".to_string())?;
        let moved = ids.remove(from);
        ids.insert(to_index.min(ids.len()), moved);
        for (position, id) in ids.iter().enumerate() {
            transaction
                .execute(
                    "UPDATE playlist_tracks SET position = ?3
                     WHERE playlist_id = ?1 AND track_id = ?2",
                    params![playlist_id, id, position as i64],
                )
                .map_err(|error| error.to_string())?;
        }
        let item_id: String = transaction
            .query_row(
                "SELECT youtube_item_id FROM playlist_tracks
                 WHERE playlist_id = ?1 AND track_id = ?2",
                params![playlist_id, track_id],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(item_id)
    }

    pub fn rename_playlist(&self, playlist_id: i64, name: &str) -> Result<(), String> {
        self.connection
            .execute(
                "UPDATE playlists SET name = ?2 WHERE id = ?1",
                params![playlist_id, name],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    /// Songs by one artist that are in the library, most played first.
    pub fn list_artist_tracks(&self, artist: &str) -> Result<Vec<Song>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT t.id, t.title, t.artist, t.thumbnail, t.duration, t.webpage_url,
                        t.genres, t.rating, t.favorite, t.play_count, t.skip_count,
                        t.last_played_at, t.hidden, t.disliked, d.path
                 FROM tracks t
                 LEFT JOIN downloads d ON d.song_id = t.id
                 WHERE t.artist = ?1 COLLATE NOCASE AND t.hidden = 0 AND t.disliked = 0
                 ORDER BY t.favorite DESC, t.play_count DESC, t.title COLLATE NOCASE
                 LIMIT 50",
            )
            .map_err(|error| error.to_string())?;
        let tracks = statement
            .query_map([artist], |row| {
                let mut song = song_from_row(row)?;
                song.local_path = row.get(14)?;
                Ok(song)
            })
            .map_err(|error| error.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())?;
        Ok(tracks)
    }

    pub fn save_download(&self, song: &Song, path: &str) -> Result<(), String> {
        self.connection
            .execute(
                "INSERT INTO downloads (
                    song_id, path, title, artist, thumbnail, duration, downloaded_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(song_id) DO UPDATE SET
                    path = excluded.path,
                    title = excluded.title,
                    artist = excluded.artist,
                    thumbnail = excluded.thumbnail,
                    duration = excluded.duration,
                    downloaded_at = excluded.downloaded_at",
                params![
                    song.id,
                    path,
                    song.title,
                    song.artist,
                    song.thumbnail,
                    song.duration,
                    Utc::now().to_rfc3339(),
                ],
            )
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn list_downloads(&self) -> Result<Vec<Song>, String> {
        let mut statement = self
            .connection
            .prepare(
                "SELECT d.song_id, d.title, d.artist, d.thumbnail, d.duration, d.path,
                        t.genres, t.rating, t.favorite, t.play_count, t.skip_count,
                        t.last_played_at, t.hidden, t.disliked
                 FROM downloads d
                 LEFT JOIN tracks t ON t.id = d.song_id
                 ORDER BY d.downloaded_at DESC",
            )
            .map_err(|error| error.to_string())?;
        let rows = statement
            .query_map([], |row| {
                let genres: Option<String> = row.get(6)?;
                let id: String = row.get(0)?;
                Ok(Song {
                    webpage_url: format!("https://www.youtube.com/watch?v={id}"),
                    id,
                    title: row.get(1)?,
                    artist: row.get(2)?,
                    thumbnail: row.get(3)?,
                    duration: row.get(4)?,
                    local_path: Some(row.get(5)?),
                    genres: genres
                        .and_then(|value| serde_json::from_str(&value).ok())
                        .unwrap_or_default(),
                    rating: row.get(7)?,
                    favorite: row.get::<_, Option<i64>>(8)?.unwrap_or_default() != 0,
                    play_count: row.get::<_, Option<i64>>(9)?.unwrap_or_default(),
                    skip_count: row.get::<_, Option<i64>>(10)?.unwrap_or_default(),
                    last_played_at: row.get(11)?,
                    hidden: row.get::<_, Option<i64>>(12)?.unwrap_or_default() != 0,
                    disliked: row.get::<_, Option<i64>>(13)?.unwrap_or_default() != 0,
                })
            })
            .map_err(|error| error.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| error.to_string())
    }

    pub fn delete_download(&self, song_id: &str) -> Result<Option<String>, String> {
        let path = self
            .connection
            .query_row(
                "SELECT path FROM downloads WHERE song_id = ?1",
                [song_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| error.to_string())?;
        self.connection
            .execute("DELETE FROM downloads WHERE song_id = ?1", [song_id])
            .map_err(|error| error.to_string())?;
        Ok(path)
    }
}

fn song_from_row(row: &Row<'_>) -> rusqlite::Result<Song> {
    let genres: String = row.get(6)?;
    Ok(Song {
        id: row.get(0)?,
        title: row.get(1)?,
        artist: row.get(2)?,
        thumbnail: row.get(3)?,
        duration: row.get(4)?,
        webpage_url: row.get(5)?,
        genres: serde_json::from_str(&genres).unwrap_or_default(),
        rating: row.get(7)?,
        favorite: row.get::<_, i64>(8)? != 0,
        play_count: row.get(9)?,
        skip_count: row.get(10)?,
        last_played_at: row.get(11)?,
        local_path: None,
        hidden: row.get::<_, Option<i64>>(12)?.unwrap_or_default() != 0,
        disliked: row.get::<_, Option<i64>>(13)?.unwrap_or_default() != 0,
    })
}

fn playlist_from_row(row: &Row<'_>) -> rusqlite::Result<Playlist> {
    Ok(Playlist {
        id: row.get(0)?,
        name: row.get(1)?,
        privacy: row.get(2)?,
        youtube_playlist_id: row.get(3)?,
        song_count: row.get(4)?,
        created_at: row.get(5)?,
    })
}

fn cleaned_genres(genres: &[String]) -> Vec<String> {
    let mut values = genres
        .iter()
        .map(|genre| genre.trim())
        .filter(|genre| !genre.is_empty())
        .map(ToOwned::to_owned)
        .collect::<Vec<_>>();
    values.sort_by_key(|genre| genre.to_lowercase());
    values.dedup_by(|left, right| left.eq_ignore_ascii_case(right));
    values.truncate(8);
    values
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_song() -> Song {
        Song {
            id: "abc123".into(),
            title: "Test Track".into(),
            artist: "Test Artist".into(),
            webpage_url: "https://www.youtube.com/watch?v=abc123".into(),
            ..Song::default()
        }
    }

    #[test]
    fn chapters_are_remembered() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        assert_eq!(database.get_chapters("abc").unwrap(), None);
        database.save_chapters("abc", &[]).unwrap();
        assert_eq!(database.get_chapters("abc").unwrap(), Some(Vec::new()));
        let chapters = vec![Chapter { title: "Intro".into(), start: 1.5 }];
        database.save_chapters("abc", &chapters).unwrap();
        assert_eq!(database.get_chapters("abc").unwrap(), Some(chapters));
    }

    #[test]
    fn feedback_and_history_are_persisted() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let song = sample_song();
        database
            .save_feedback(&FeedbackUpdate {
                song: song.clone(),
                rating: Some(5),
                favorite: true,
                genres: vec!["Indie".into()],
                hidden: None,
                disliked: None,
            })
            .unwrap();
        database.record_listen(&song, true, false).unwrap();

        let saved = database.get_song(&song.id).unwrap().unwrap();
        assert_eq!(saved.rating, Some(5));
        assert!(saved.favorite);
        assert_eq!(saved.genres, vec!["Indie"]);
        assert_eq!(saved.play_count, 1);

        database
            .save_feedback(&FeedbackUpdate {
                song: saved.clone(),
                rating: saved.rating,
                favorite: false,
                genres: saved.genres.clone(),
                hidden: Some(true),
                disliked: Some(true),
            })
            .unwrap();
        let blocked = database.get_song(&song.id).unwrap().unwrap();
        assert!(blocked.hidden);
        assert!(blocked.disliked);
        assert!(!blocked.favorite);
        assert_eq!(blocked.rating, Some(1));
    }

    #[test]
    fn playlists_store_tracks_in_order() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let playlist = database
            .create_playlist("Road trip", "public", "PL-test")
            .unwrap();
        let song = sample_song();
        database
            .add_to_playlist(playlist.id, &song, "PLI-test")
            .unwrap();

        let playlists = database.list_playlists().unwrap();
        assert_eq!(playlists[0].song_count, 1);
        assert_eq!(
            database.list_playlist_tracks(playlist.id).unwrap()[0].id,
            song.id
        );
        assert_eq!(
            database
                .playlist_item_id(playlist.id, &song.id)
                .unwrap()
                .as_deref(),
            Some("PLI-test")
        );
        database
            .remove_from_playlist(playlist.id, &song.id)
            .unwrap();
        assert!(database
            .list_playlist_tracks(playlist.id)
            .unwrap()
            .is_empty());
        database.delete_playlist(playlist.id).unwrap();
        assert!(database.list_playlists().unwrap().is_empty());
    }

    #[test]
    fn playlist_songs_can_be_reordered() {
        let mut database = Database::open(Path::new(":memory:")).unwrap();
        let playlist = database
            .create_playlist("Mix", "local", "local:test")
            .unwrap();
        for (index, id) in ["one", "two", "three"].into_iter().enumerate() {
            let song = Song {
                id: id.into(),
                title: id.into(),
                artist: "Artist".into(),
                ..sample_song()
            };
            database
                .add_to_playlist(playlist.id, &song, &format!("item-{index}"))
                .unwrap();
        }
        let order = |database: &Database| {
            database
                .list_playlist_tracks(playlist.id)
                .unwrap()
                .into_iter()
                .map(|song| song.id)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            database.move_playlist_track(playlist.id, "three", 0).unwrap(),
            "item-2"
        );
        assert_eq!(order(&database), ["three", "one", "two"]);
        database.move_playlist_track(playlist.id, "three", 9).unwrap();
        assert_eq!(order(&database), ["one", "two", "three"]);
        assert_eq!(
            database.list_artist_tracks("artist").unwrap().len(),
            3,
            "artist lookups ignore case"
        );
    }

    #[test]
    fn downloaded_songs_keep_their_local_path() {
        let database = Database::open(Path::new(":memory:")).unwrap();
        let song = sample_song();
        database.upsert_song(&song).unwrap();
        database
            .save_download(&song, r"C:\Users\Test\Downloads\Test Track.mp3")
            .unwrap();

        let downloaded = database.list_downloads().unwrap();
        assert_eq!(downloaded.len(), 1);
        assert_eq!(
            downloaded[0].local_path.as_deref(),
            Some(r"C:\Users\Test\Downloads\Test Track.mp3")
        );
        assert!(database.delete_download(&song.id).unwrap().is_some());
        assert!(database.list_downloads().unwrap().is_empty());
    }
}
