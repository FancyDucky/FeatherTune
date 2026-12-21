//! Turns a Spotify link, a YouTube playlist link, or a pasted list of songs
//! into YouTube songs for a playlist on this PC.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::models::Song;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportTrack {
    pub title: String,
    pub artist: String,
    /// Length in seconds, when the source knows it.
    pub duration: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub name: String,
    pub source: String,
    /// Songs that still need a YouTube match.
    pub tracks: Vec<ImportTrack>,
    /// Songs that are already on YouTube (from a YouTube playlist link).
    pub songs: Vec<Song>,
}

pub enum Source {
    Spotify { kind: &'static str, id: String },
    YouTubePlaylist(String),
    Text(String),
}

pub fn classify(input: &str) -> Result<Source, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Paste a Spotify or YouTube playlist link, or a list of songs.".into());
    }
    let single_line = !trimmed.contains('\n');
    if single_line {
        if let Some(rest) = trimmed.strip_prefix("spotify:") {
            let mut parts = rest.split(':');
            if let (Some(kind), Some(id)) = (parts.next(), parts.next()) {
                return spotify_source(kind, id);
            }
        }
        if let Ok(url) = Url::parse(trimmed) {
            let host = url
                .host_str()
                .unwrap_or_default()
                .trim_start_matches("www.")
                .to_ascii_lowercase();
            if host == "open.spotify.com" {
                let segments = url
                    .path_segments()
                    .map(|segments| {
                        segments
                            .filter(|segment| !segment.is_empty() && !segment.starts_with("intl-"))
                            .filter(|segment| *segment != "embed")
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                if let [kind, id, ..] = segments.as_slice() {
                    return spotify_source(kind, id);
                }
                return Err("Use a link to a Spotify playlist or album.".into());
            }
            if matches!(
                host.as_str(),
                "youtube.com" | "m.youtube.com" | "music.youtube.com"
            ) {
                if url.query_pairs().any(|(key, _)| key == "list") {
                    return Ok(Source::YouTubePlaylist(trimmed.to_string()));
                }
                return Err("That YouTube link is not a playlist.".into());
            }
            return Err("Only Spotify and YouTube playlist links are supported.".into());
        }
    }
    Ok(Source::Text(trimmed.to_string()))
}

fn spotify_source(kind: &str, id: &str) -> Result<Source, String> {
    let kind = match kind {
        "playlist" => "playlist",
        "album" => "album",
        _ => return Err("Use a link to a Spotify playlist or album.".into()),
    };
    let id = id.split('?').next().unwrap_or_default();
    if id.len() != 22 || !id.chars().all(|character| character.is_ascii_alphanumeric()) {
        return Err("That Spotify link looks incomplete.".into());
    }
    Ok(Source::Spotify {
        kind,
        id: id.to_string(),
    })
}

/// Reads the public embed page, which lists a playlist's songs without
/// needing a Spotify account.
pub async fn spotify_tracks(kind: &str, id: &str) -> Result<(String, Vec<ImportTrack>), String> {
    let html = reqwest::Client::builder()
        .user_agent(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        )
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|error| error.to_string())?
        .get(format!("https://open.spotify.com/embed/{kind}/{id}"))
        .send()
        .await
        .map_err(|error| format!("Could not reach Spotify: {error}"))?
        .error_for_status()
        .map_err(|_| "Spotify did not share that playlist. Check that it is public.".to_string())?
        .text()
        .await
        .map_err(|error| error.to_string())?;
    parse_spotify_embed(&html)
}

pub fn parse_spotify_embed(html: &str) -> Result<(String, Vec<ImportTrack>), String> {
    let unreadable = || "Spotify changed its page and the songs could not be read.".to_string();
    let start_tag = "<script id=\"__NEXT_DATA__\" type=\"application/json\">";
    let start = html.find(start_tag).ok_or_else(unreadable)? + start_tag.len();
    let end = start + html[start..].find("</script>").ok_or_else(unreadable)?;
    let data: Value = serde_json::from_str(&html[start..end]).map_err(|_| unreadable())?;
    let entity = data
        .pointer("/props/pageProps/state/data/entity")
        .ok_or_else(unreadable)?;
    let name = entity
        .get("name")
        .or_else(|| entity.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("Imported playlist")
        .to_string();
    let tracks = entity
        .get("trackList")
        .and_then(Value::as_array)
        .ok_or_else(unreadable)?
        .iter()
        .filter_map(|track| {
            let title = track.get("title")?.as_str()?.trim().to_string();
            let artist = track
                .get("subtitle")
                .and_then(Value::as_str)
                .unwrap_or_default()
                // Spotify separates featured artists with a non-breaking space.
                .replace('\u{a0}', " ")
                .trim()
                .to_string();
            (!title.is_empty()).then(|| ImportTrack {
                title,
                artist,
                duration: track
                    .get("duration")
                    .and_then(Value::as_f64)
                    .map(|milliseconds| milliseconds / 1000.0),
            })
        })
        .collect::<Vec<_>>();
    if tracks.is_empty() {
        return Err("That Spotify playlist has no songs FeatherTune can read.".into());
    }
    Ok((name, tracks))
}

fn split_csv_line(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut characters = line.chars().peekable();
    while let Some(character) = characters.next() {
        match character {
            '"' if quoted && characters.peek() == Some(&'"') => {
                field.push('"');
                characters.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => fields.push(std::mem::take(&mut field)),
            _ => field.push(character),
        }
    }
    fields.push(field);
    fields.into_iter().map(|field| field.trim().to_string()).collect()
}

/// Accepts a CSV export (Exportify, TuneMyMusic, ...) with title and artist
/// columns, or one song per line as "Artist - Title".
pub fn parse_text(text: &str) -> Vec<ImportTrack> {
    let lines = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>();
    let Some(first) = lines.first() else {
        return Vec::new();
    };

    let header = split_csv_line(first)
        .into_iter()
        .map(|field| field.to_lowercase())
        .collect::<Vec<_>>();
    let column = |names: &[&str]| {
        header
            .iter()
            .position(|field| names.iter().any(|name| field == name))
    };
    let title_column = column(&["track name", "title", "track", "song", "name", "song name"]);
    let artist_column = column(&["artist name(s)", "artist", "artists", "artist name"]);
    if let (Some(title_column), Some(artist_column)) = (title_column, artist_column) {
        let duration_column = column(&["duration (ms)", "duration_ms", "duration"]);
        return lines[1..]
            .iter()
            .filter_map(|line| {
                let fields = split_csv_line(line);
                let title = fields.get(title_column)?.clone();
                let artist = fields
                    .get(artist_column)
                    .map(|value| value.split(';').next().unwrap_or(value).trim().to_string())
                    .unwrap_or_default();
                let duration = duration_column
                    .and_then(|index| fields.get(index))
                    .and_then(|value| value.parse::<f64>().ok())
                    // Exports give milliseconds; plain seconds are already small.
                    .map(|value| if value > 10_000.0 { value / 1000.0 } else { value });
                (!title.is_empty()).then_some(ImportTrack {
                    title,
                    artist,
                    duration,
                })
            })
            .collect();
    }

    lines
        .iter()
        .filter_map(|line| {
            // Drop list numbering like "12." or "3)", but keep names such as
            // "50 Cent".
            let digits = line.len()
                - line
                    .trim_start_matches(|character: char| character.is_ascii_digit())
                    .len();
            let line = match line[digits..].chars().next() {
                Some('.' | ')') if digits > 0 => line[digits + 1..].trim(),
                _ => line,
            };
            if line.is_empty() {
                return None;
            }
            for separator in [" - ", " – ", " — ", "\t"] {
                if let Some((artist, title)) = line.split_once(separator) {
                    return Some(ImportTrack {
                        title: title.trim().to_string(),
                        artist: artist.trim().to_string(),
                        duration: None,
                    });
                }
            }
            if let Some((title, artist)) = line.rsplit_once(" by ") {
                return Some(ImportTrack {
                    title: title.trim().to_string(),
                    artist: artist.trim().to_string(),
                    duration: None,
                });
            }
            Some(ImportTrack {
                title: line.to_string(),
                artist: String::new(),
                duration: None,
            })
        })
        .collect()
}

fn words(value: &str) -> Vec<String> {
    value
        .to_lowercase()
        .split(|character: char| !character.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

const UNWANTED: &[&str] = &[
    "live", "cover", "karaoke", "instrumental", "remix", "sped", "slowed", "nightcore",
    "reaction", "8d", "lesson", "tutorial", "reverb", "extended", "concert", "festival",
    "glastonbury", "coachella", "tour", "session", "sessions", "medley", "megamix",
    "rehearsal", "acoustic", "unplugged", "demo",
];

/// Scores how well a YouTube result matches the wanted song; higher is better.
pub fn match_score(wanted: &ImportTrack, candidate: &Song) -> f64 {
    let wanted_title = words(&wanted.title);
    let wanted_artist = words(&wanted.artist);
    let found = words(&format!("{} {}", candidate.title, candidate.artist));
    let share = |wanted: &[String]| {
        if wanted.is_empty() {
            return 1.0;
        }
        wanted.iter().filter(|word| found.contains(word)).count() as f64 / wanted.len() as f64
    };
    let mut score = share(&wanted_title) * 3.0 + share(&wanted_artist) * 2.0;
    for word in UNWANTED {
        let word = word.to_string();
        if found.contains(&word) && !wanted_title.contains(&word) {
            score -= 1.5;
        }
    }
    match (wanted.duration, candidate.duration) {
        (Some(wanted), Some(found)) => {
            let difference = (wanted - found).abs();
            score += if difference <= 3.0 {
                1.5
            } else if difference <= 10.0 {
                0.8
            } else if difference > 60.0 {
                -2.0
            } else {
                0.0
            };
        }
        // No length to compare (a pasted list): most songs are under seven
        // minutes, while live sets and medleys run much longer.
        (None, Some(found)) if found > 600.0 => score -= 2.5,
        (None, Some(found)) if found > 420.0 => score -= 1.0,
        _ => {}
    }
    if found.iter().any(|word| word == "official") {
        score += 0.4;
    }
    let lower_artist = candidate.artist.to_lowercase();
    if lower_artist.ends_with(" - topic") || lower_artist.ends_with("vevo") {
        score += 0.5;
    }
    if !wanted_artist.is_empty() && words(&candidate.artist).starts_with(&wanted_artist) {
        // Uploaded by the artist's own channel.
        score += 0.5;
    }
    score
}

pub fn search_query(track: &ImportTrack) -> String {
    if track.artist.is_empty() {
        track.title.clone()
    } else {
        format!("{} {}", track.artist, track.title)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_links_and_lists() {
        assert!(matches!(
            classify("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc").unwrap(),
            Source::Spotify { kind: "playlist", .. }
        ));
        assert!(matches!(
            classify("https://open.spotify.com/intl-de/album/4aawyAB9vmqN3uQ7FjRGTy").unwrap(),
            Source::Spotify { kind: "album", .. }
        ));
        assert!(matches!(
            classify("spotify:playlist:37i9dQZF1DXcBWIGoYBM5M").unwrap(),
            Source::Spotify { .. }
        ));
        assert!(matches!(
            classify("https://www.youtube.com/playlist?list=PL123").unwrap(),
            Source::YouTubePlaylist(_)
        ));
        assert!(classify("https://www.youtube.com/watch?v=dQw4w9WgXcQ").is_err());
        assert!(classify("https://example.com/list").is_err());
        assert!(matches!(classify("Daft Punk - One More Time").unwrap(), Source::Text(_)));
    }

    #[test]
    fn parses_pasted_lists_and_csv_exports() {
        let pasted = parse_text(
            "1. Daft Punk - One More Time\nHarder Better by Daft Punk\n\nSolo\n50 Cent - In Da Club",
        );
        assert_eq!(pasted.len(), 4);
        assert_eq!(pasted[0].artist, "Daft Punk");
        assert_eq!(pasted[0].title, "One More Time");
        assert_eq!(pasted[1].artist, "Daft Punk");
        assert_eq!(pasted[2].artist, "");
        assert_eq!(pasted[3].artist, "50 Cent");

        let csv = "\"Track URI\",\"Track Name\",\"Artist Name(s)\",\"Duration (ms)\"\n\
                   \"spotify:track:1\",\"Song, With Comma\",\"Artist A;Artist B\",\"201000\"";
        let tracks = parse_text(csv);
        assert_eq!(
            tracks,
            vec![ImportTrack {
                title: "Song, With Comma".into(),
                artist: "Artist A".into(),
                duration: Some(201.0),
            }]
        );
    }

    #[test]
    fn reads_the_spotify_embed_data() {
        let html = r#"<html><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"state":{"data":{"entity":{"name":"Road Trip","trackList":[{"title":"Song","subtitle":"Artist,\u00a0Guest","duration":200500}]}}}}}}</script></html>"#;
        let (name, tracks) = parse_spotify_embed(html).unwrap();
        assert_eq!(name, "Road Trip");
        assert_eq!(tracks[0].artist, "Artist, Guest");
        assert_eq!(tracks[0].duration, Some(200.5));
    }

    #[test]
    fn prefers_the_original_recording() {
        let wanted = ImportTrack {
            title: "One More Time".into(),
            artist: "Daft Punk".into(),
            duration: Some(320.0),
        };
        let song = |title: &str, artist: &str, duration: f64| Song {
            id: "aaaaaaaaaaa".into(),
            title: title.into(),
            artist: artist.into(),
            duration: Some(duration),
            ..Song::default()
        };
        let original = song("Daft Punk - One More Time (Official Video)", "Daft Punk", 322.0);
        let cover = song("One More Time (Piano Cover)", "Some Pianist", 250.0);
        let live = song("Daft Punk - One More Time (Live)", "Fan", 400.0);
        assert!(match_score(&wanted, &original) > match_score(&wanted, &cover));
        assert!(match_score(&wanted, &original) > match_score(&wanted, &live));
    }

    #[test]
    fn pasted_songs_avoid_long_live_versions() {
        let wanted = |title: &str, artist: &str| ImportTrack {
            title: title.into(),
            artist: artist.into(),
            duration: None,
        };
        let song = |title: &str, artist: &str, duration: f64| Song {
            id: "aaaaaaaaaaa".into(),
            title: title.into(),
            artist: artist.into(),
            duration: Some(duration),
            ..Song::default()
        };
        let one_more_time = wanted("One More Time", "Daft Punk");
        assert!(
            match_score(&one_more_time, &song("Daft Punk - One More Time (Official Video)", "Daft Punk", 322.0))
                > match_score(&one_more_time, &song("Daft Punk - Alive 2007 One More Time, Aerodynamic", "Remastered Memories", 735.0))
        );
        let dreams = wanted("Dreams", "Fleetwood Mac");
        assert!(
            match_score(&dreams, &song("Fleetwood Mac - Dreams (Official Music Video)", "Fleetwood Mac", 257.0))
                > match_score(&dreams, &song("Fleetwood Mac - Dreams 1977 Extended Version", "Martin Martorell", 758.0))
        );
        let brightside = wanted("Mr. Brightside", "The Killers");
        assert!(
            match_score(&brightside, &song("The Killers - Mr. Brightside (Official Music Video)", "The Killers", 228.0))
                > match_score(&brightside, &song("The Killers - Mr Brightside | Glastonbury 2019", "BBC Music", 331.0))
        );
    }
}
