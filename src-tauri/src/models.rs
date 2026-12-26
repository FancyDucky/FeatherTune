use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Song {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub thumbnail: Option<String>,
    pub duration: Option<f64>,
    pub webpage_url: String,
    pub genres: Vec<String>,
    pub rating: Option<i64>,
    pub favorite: bool,
    pub play_count: i64,
    pub skip_count: i64,
    pub last_played_at: Option<String>,
    pub local_path: Option<String>,
    pub hidden: bool,
    pub disliked: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedbackUpdate {
    pub song: Song,
    pub rating: Option<i64>,
    pub favorite: bool,
    pub genres: Vec<String>,
    #[serde(default)]
    pub hidden: Option<bool>,
    #[serde(default)]
    pub disliked: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueState {
    pub items: Vec<Song>,
    pub current_index: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamInfo {
    pub stream_url: String,
    pub playback_mode: String,
    pub song: Song,
    pub chapters: Vec<Chapter>,
}

/// A named part of a long video, such as one song in a mix.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    pub title: String,
    /// Where it begins, in seconds.
    pub start: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    pub song: Song,
    pub score: f64,
    pub reason: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    pub available: bool,
    pub version: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub path: String,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub song_id: String,
    pub percent: f64,
    pub status: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: i64,
    pub name: String,
    pub privacy: String,
    pub youtube_playlist_id: String,
    pub song_count: i64,
    pub created_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YouTubeAuthStatus {
    pub configured: bool,
    pub connected: bool,
    pub account_name: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthConfig {
    pub client_id: String,
    pub client_secret: String,
}

#[derive(Clone, Debug)]
pub struct RecommendationSeed {
    pub query: String,
    pub reason: String,
    pub weight: f64,
}

#[derive(Clone, Debug, Default)]
pub struct PreferenceProfile {
    pub artist_scores: std::collections::HashMap<String, f64>,
    pub genre_scores: std::collections::HashMap<String, f64>,
    pub disliked_ids: std::collections::HashSet<String>,
    pub hidden_ids: std::collections::HashSet<String>,
    pub recent_ids: std::collections::HashSet<String>,
    pub seeds: Vec<RecommendationSeed>,
}
