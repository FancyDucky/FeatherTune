use std::collections::{HashMap, HashSet};

use crate::models::{PreferenceProfile, Song, Suggestion};

pub fn rank(
    candidates: Vec<(Song, String, f64)>,
    profile: &PreferenceProfile,
    limit: usize,
) -> Vec<Suggestion> {
    let mut seen = HashSet::new();
    let mut ranked = candidates
        .into_iter()
        .filter(|(song, _, _)| {
            seen.insert(song.id.clone())
                && !profile.disliked_ids.contains(&song.id)
                && !profile.hidden_ids.contains(&song.id)
                && !song.hidden
                && !song.disliked
        })
        .map(|(song, reason, seed_weight)| {
            let artist_score = profile
                .artist_scores
                .get(&song.artist.to_lowercase())
                .copied()
                .unwrap_or_default();
            let genre_score = song
                .genres
                .iter()
                .filter_map(|genre| profile.genre_scores.get(&genre.to_lowercase()))
                .sum::<f64>();
            let novelty = if profile.recent_ids.contains(&song.id) {
                -2.5
            } else {
                1.0
            };
            let score = 1.0
                + seed_weight.min(5.0) * 0.55
                + artist_score * 0.7
                + genre_score * 0.45
                + novelty;
            Suggestion {
                song,
                score,
                reason,
            }
        })
        .collect::<Vec<_>>();

    ranked.sort_by(|left, right| right.score.total_cmp(&left.score));

    // Keep the list from collapsing into one artist even when that artist is highly rated.
    let mut artist_counts = HashMap::<String, usize>::new();
    ranked
        .into_iter()
        .filter(|suggestion| {
            let count = artist_counts
                .entry(suggestion.song.artist.to_lowercase())
                .or_default();
            if *count >= 2 {
                false
            } else {
                *count += 1;
                true
            }
        })
        .take(limit)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song(id: &str, artist: &str) -> Song {
        Song {
            id: id.into(),
            title: id.into(),
            artist: artist.into(),
            webpage_url: format!("https://www.youtube.com/watch?v={id}"),
            ..Song::default()
        }
    }

    #[test]
    fn removes_dislikes_and_limits_artist_repetition() {
        let mut profile = PreferenceProfile::default();
        profile.disliked_ids.insert("ddddddddddd".into());
        profile.hidden_ids.insert("ffffffffff".into());
        let candidates = vec![
            (song("aaaaaaaaaaa", "Artist A"), "Liked artist".into(), 5.0),
            (song("bbbbbbbbbbb", "Artist A"), "Liked artist".into(), 5.0),
            (song("ccccccccccc", "Artist A"), "Liked artist".into(), 5.0),
            (song("ddddddddddd", "Artist B"), "Genre".into(), 4.0),
            (song("eeeeeeeeeee", "Artist C"), "Genre".into(), 3.0),
            (song("ffffffffff", "Artist D"), "Hidden".into(), 6.0),
        ];

        let result = rank(candidates, &profile, 10);
        assert_eq!(
            result
                .iter()
                .filter(|item| item.song.artist == "Artist A")
                .count(),
            2
        );
        assert!(!result.iter().any(|item| item.song.id == "ddddddddddd"));
        assert!(!result.iter().any(|item| item.song.id == "ffffffffff"));
    }
}
