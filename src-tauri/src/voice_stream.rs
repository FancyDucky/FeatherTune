//! Opens a song for the Discord bot at any point, quickly.
//!
//! songbird's own HTTP input can't jump: skipping ahead downloads everything
//! in between, and skipping back starts over from the first byte. YouTube's
//! M4A audio is cut into pieces of about ten seconds, with an index of them at
//! the front. This reads that index and fetches only from the piece that holds
//! the wanted moment, keeping a couple of minutes loaded ahead so a slow
//! network doesn't interrupt the music.

use std::io::{self, Read, Seek, SeekFrom};
use std::time::Duration;

use songbird::input::{codecs, AudioStream, Input, LiveInput};
use symphonia::core::formats::{SeekMode, SeekTo};
use symphonia::core::io::MediaSource;
use symphonia::core::units::Time;

/// Bytes fetched per request: about 16 seconds of audio.
const CHUNK_BYTES: u64 = 256 * 1024;
/// Chunks kept ready ahead of the one being played.
const CHUNKS_AHEAD: usize = 8;
/// Tries per chunk before the song is given up on.
const ATTEMPTS: u32 = 4;
/// A song this close to its beginning plays from the top.
pub const START_SLACK: f64 = 2.0;

/// A song ready to play, and the point in it where the audio begins. songbird
/// counts a track's position from there.
pub struct Opened {
    pub input: Input,
    pub starts_at: f64,
}

/// Opens a YouTube stream. `target` gives the wanted position in seconds; it
/// is asked again once the audio has loaded, as the music plays on meanwhile.
pub async fn open_url(
    client: &reqwest012::Client,
    url: &str,
    target: impl Fn() -> f64,
) -> Result<Opened, String> {
    let (head, total) = fetch(client, url, 0, CHUNK_BYTES - 1).await?;
    let wanted = target();
    let piece = (wanted > START_SLACK)
        .then(|| read_index(&head))
        .flatten()
        .and_then(|index| index.piece_at(wanted));
    let (start, next, piece_starts_at) = match piece {
        Some((prefix, offset, starts_at)) => (head[..prefix].to_vec(), offset, starts_at),
        // Near the start, or a format without an index: read from the top.
        None => {
            let next = head.len() as u64;
            (head, next, 0.0)
        }
    };
    let (sender, chunks) = flume::bounded(CHUNKS_AHEAD);
    tokio::spawn(load_ahead(client.clone(), url.to_string(), next, total, sender));
    let source = ChunkReader { current: start, at: 0, chunks };
    let input = Input::Live(LiveInput::Raw(AudioStream { input: Box::new(source) }), None);
    ready(input, piece_starts_at, target).await
}

/// Parses `input`, whose audio begins `starts_at` seconds into the song, and
/// moves it to the wanted position.
pub async fn ready(
    input: Input,
    starts_at: f64,
    target: impl Fn() -> f64,
) -> Result<Opened, String> {
    let mut input = input
        .make_playable_async(codecs::get_codec_registry(), codecs::get_probe())
        .await
        .map_err(|error| format!("the audio could not be opened ({error})"))?;
    let wanted = target();
    let skip = wanted - starts_at;
    if wanted <= START_SLACK || skip <= 0.0 {
        return Ok(Opened { input, starts_at });
    }
    // Moving inside the file waits for data, so keep it off the async threads.
    tokio::task::spawn_blocking(move || {
        let Some(parsed) = input.parsed_mut() else {
            return Err("the audio could not be read".to_string());
        };
        let track_id = parsed.track_id;
        let landed = parsed
            .format
            .seek(
                SeekMode::Accurate,
                SeekTo::Time { time: Time::from(skip), track_id: Some(track_id) },
            )
            .map_err(|error| format!("the audio could not skip to that point ({error})"))?;
        parsed.decoder.reset();
        let skipped = match parsed.decoder.codec_params().time_base {
            Some(base) => {
                let time = base.calc_time(landed.actual_ts);
                time.seconds as f64 + time.frac
            }
            None => skip,
        };
        Ok(Opened { input, starts_at: starts_at + skipped })
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Fetches bytes `from..=to`, with the stream's full size when it's known.
async fn fetch(
    client: &reqwest012::Client,
    url: &str,
    from: u64,
    to: u64,
) -> Result<(Vec<u8>, Option<u64>), String> {
    let response = client
        .get(url)
        .header("Range", format!("bytes={from}-{to}"))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("the audio could not be reached ({})", error.without_url()))?;
    if !response.status().is_success() {
        return Err(format!("YouTube refused the audio ({})", response.status()));
    }
    let total = response
        .headers()
        .get("Content-Range")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.rsplit('/').next())
        .and_then(|value| value.parse().ok());
    let body = response
        .bytes()
        .await
        .map_err(|error| format!("the audio was interrupted ({})", error.without_url()))?;
    Ok((body.to_vec(), total))
}

/// Fetches the rest of the stream, waiting whenever enough is loaded ahead.
/// Stops when the track is dropped.
async fn load_ahead(
    client: reqwest012::Client,
    url: String,
    mut next: u64,
    total: Option<u64>,
    sender: flume::Sender<io::Result<Vec<u8>>>,
) {
    while total.is_none_or(|total| next < total) {
        let last = total.map_or(u64::MAX, |total| total - 1).min(next + CHUNK_BYTES - 1);
        let mut attempt = 1;
        let chunk = loop {
            match fetch(&client, &url, next, last).await {
                Ok((chunk, _)) => break Ok(chunk),
                Err(_) if attempt < ATTEMPTS && !sender.is_disconnected() => {
                    tokio::time::sleep(Duration::from_millis(400 * u64::from(attempt))).await;
                    attempt += 1;
                }
                Err(error) => break Err(io::Error::other(error)),
            }
        };
        let size = chunk.as_ref().map_or(0, Vec::len) as u64;
        if sender.send_async(chunk).await.is_err() || size == 0 {
            return;
        }
        next += size;
    }
}

/// Hands loaded chunks to the audio decoder in order.
struct ChunkReader {
    current: Vec<u8>,
    at: usize,
    chunks: flume::Receiver<io::Result<Vec<u8>>>,
}

impl Read for ChunkReader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        while self.at >= self.current.len() {
            match self.chunks.recv() {
                Ok(chunk) => {
                    self.current = chunk?;
                    self.at = 0;
                }
                // Everything has been read.
                Err(_) => return Ok(0),
            }
        }
        let count = buffer.len().min(self.current.len() - self.at);
        buffer[..count].copy_from_slice(&self.current[self.at..self.at + count]);
        self.at += count;
        Ok(count)
    }
}

impl Seek for ChunkReader {
    fn seek(&mut self, _position: SeekFrom) -> io::Result<u64> {
        Err(io::ErrorKind::Unsupported.into())
    }
}

impl MediaSource for ChunkReader {
    fn is_seekable(&self) -> bool {
        false
    }

    fn byte_len(&self) -> Option<u64> {
        None
    }
}

/// Where each piece of a segmented MP4 sits.
#[derive(Debug, PartialEq)]
struct Index {
    /// Length of the file's opening part, which every piece needs before it.
    prefix: usize,
    /// Each piece's first byte and start time in seconds.
    pieces: Vec<(u64, f64)>,
}

impl Index {
    /// The prefix length, first byte and start time of the piece playing at `time`.
    fn piece_at(&self, time: f64) -> Option<(usize, u64, f64)> {
        let (offset, starts_at) = *self.pieces.iter().rev().find(|(_, start)| *start <= time)?;
        Some((self.prefix, offset, starts_at))
    }
}

/// Reads the segment index ("sidx") from the start of an MP4. None when there
/// isn't one, or `head` doesn't hold all of it.
fn read_index(head: &[u8]) -> Option<Index> {
    let u16_at = |at: usize| Some(u16::from_be_bytes(head.get(at..at + 2)?.try_into().ok()?));
    let u32_at = |at: usize| Some(u32::from_be_bytes(head.get(at..at + 4)?.try_into().ok()?));
    let u64_at = |at: usize| Some(u64::from_be_bytes(head.get(at..at + 8)?.try_into().ok()?));
    if head.get(4..8)? != b"ftyp" {
        return None;
    }
    let mut at = 0usize;
    loop {
        let size = u32_at(at)? as usize;
        let end = at.checked_add(size)?;
        // Sizes below 8 are special forms that audio streams don't use here.
        if size < 8 || end > head.len() {
            return None;
        }
        if head.get(at + 4..at + 8)? != b"sidx" {
            at = end;
            continue;
        }
        let version = *head.get(at + 8)?;
        let timescale = f64::from(u32_at(at + 16)?);
        if timescale == 0.0 {
            return None;
        }
        let (first_offset, mut entry) = if version == 0 {
            (u64::from(u32_at(at + 24)?), at + 28)
        } else {
            (u64_at(at + 28)?, at + 36)
        };
        let count = u16_at(entry + 2)?;
        entry += 4;
        let mut offset = end as u64 + first_offset;
        let mut ticks = 0u64;
        let mut pieces = Vec::with_capacity(count as usize);
        for _ in 0..count {
            let size = u32_at(entry)?;
            // The top bit marks an index of indexes, which can't be used directly.
            if size & 0x8000_0000 != 0 {
                return None;
            }
            pieces.push((offset, ticks as f64 / timescale));
            offset += u64::from(size);
            ticks += u64::from(u32_at(entry + 4)?);
            entry += 12;
        }
        return Some(Index { prefix: end, pieces });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn atom(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut atom = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        atom.extend_from_slice(kind);
        atom.extend_from_slice(body);
        atom
    }

    fn sidx(sizes: &[u32]) -> Vec<u8> {
        let mut body = vec![0, 0, 0, 0]; // version and flags
        for value in [1u32, 1000, 0, 0] {
            body.extend_from_slice(&value.to_be_bytes()); // id, timescale, first time, gap
        }
        body.extend_from_slice(&[0, 0]);
        body.extend_from_slice(&(sizes.len() as u16).to_be_bytes());
        for size in sizes {
            body.extend_from_slice(&size.to_be_bytes());
            body.extend_from_slice(&10_000u32.to_be_bytes());
            body.extend_from_slice(&[0; 4]);
        }
        atom(b"sidx", &body)
    }

    #[test]
    fn finds_the_piece_holding_a_time() {
        let mut file = atom(b"ftyp", b"dash");
        file.extend(atom(b"moov", &[0; 40]));
        file.extend(sidx(&[500, 600, 700]));
        let prefix = file.len();
        file.extend([0; 50]);
        let index = read_index(&file).expect("has an index");
        let first = prefix as u64;
        assert_eq!(index.prefix, prefix);
        assert_eq!(index.piece_at(0.0), Some((prefix, first, 0.0)));
        assert_eq!(index.piece_at(9.9), Some((prefix, first, 0.0)));
        assert_eq!(index.piece_at(10.0), Some((prefix, first + 500, 10.0)));
        // Past the end: the last piece.
        assert_eq!(index.piece_at(99.0), Some((prefix, first + 1100, 20.0)));
    }

    #[test]
    fn unusable_files_have_no_index() {
        assert_eq!(read_index(b""), None);
        assert_eq!(read_index(b"\x1a\x45\xdf\xa3 webm, not mp4"), None);
        let mut cut_off = atom(b"ftyp", b"dash");
        cut_off.extend(sidx(&[500, 600]));
        cut_off.truncate(cut_off.len() - 5);
        assert_eq!(read_index(&cut_off), None);
    }

    /// Decodes about `frames` mono samples from where `opened` starts.
    fn samples(opened: Opened, frames: usize) -> Vec<f32> {
        use symphonia::core::audio::SampleBuffer;
        let mut input = opened.input;
        let parsed = input.parsed_mut().expect("parsed");
        let mut output = Vec::new();
        while output.len() < frames {
            let packet = parsed.format.next_packet().expect("a packet");
            if packet.track_id() != parsed.track_id {
                continue;
            }
            let decoded = parsed.decoder.decode(&packet).expect("decodes");
            let channels = decoded.spec().channels.count();
            let mut buffer = SampleBuffer::<f32>::new(decoded.capacity() as u64, *decoded.spec());
            buffer.copy_interleaved_ref(decoded);
            output.extend(buffer.samples().iter().step_by(channels));
        }
        output
    }

    /// Jumps around real YouTube streams (needs a file with the URL of a two-hour one,
    /// or its length in FT_STREAM_SECONDS):
    /// `FT_STREAM_URL=<file> cargo test jumps_in_a_real -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn jumps_in_a_real_stream() {
        let file = std::env::var("FT_STREAM_URL").expect("a file holding a stream URL");
        let url = std::fs::read_to_string(file).unwrap().trim().to_string();
        let length = std::env::var("FT_STREAM_SECONDS").map_or(7200.0, |value| value.parse().unwrap());
        let client = reqwest012::Client::new();
        tauri::async_runtime::block_on(async {
            for at in [0.0, 100.0, 3600.0, 224.0, 7000.0].into_iter().filter(|at| *at < length) {
                let began = std::time::Instant::now();
                let opened = open_url(&client, &url, || at).await.expect("opens");
                let took = began.elapsed();
                eprintln!("{at}s: starts at {:.3}s, ready in {took:?}", opened.starts_at);
                assert!((opened.starts_at - at).abs() < 0.1);
                assert!(took < Duration::from_secs(5));
                let heard = tokio::task::spawn_blocking(move || samples(opened, 44_100)).await.unwrap();
                assert!(heard.iter().any(|sample| sample.abs() > 0.001), "silent at {at}s");
            }
            // The jump must land on the same audio as playing up to it.
            let jumped = open_url(&client, &url, || 100.0).await.unwrap();
            let from = (jumped.starts_at * 44_100.0).round() as usize;
            let played = open_url(&client, &url, || 0.0).await.unwrap();
            let (jumped, played) = tokio::task::spawn_blocking(move || {
                (samples(jumped, 44_100), samples(played, from + 48_000))
            })
            .await
            .unwrap();
            // The first packets differ slightly while the decoder settles.
            let (difference, shift) = (-2_048i64..=2_048)
                .map(|shift| {
                    let worst = (8_192..40_000)
                        .map(|at| (jumped[at] - played[(from as i64 + at as i64 + shift) as usize]).abs())
                        .fold(0.0, f32::max);
                    (worst, shift)
                })
                .min_by(|a, b| a.0.total_cmp(&b.0))
                .unwrap();
            eprintln!("closest to straight playback: {shift} samples away, difference {difference}");
            // One audio packet (23 ms) is as close as a jump can land.
            assert!(shift.abs() <= 1_024);
            assert!(difference < 0.01);
        });
    }
}
