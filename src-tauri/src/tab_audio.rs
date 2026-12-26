//! Receives a browser tab's sound from the FeatherTune Rooms extension.
//!
//! The extension connects to a WebSocket on this PC only. It says what the tab
//! plays and streams the tab's sound (48 kHz stereo, 16-bit); the Discord bot
//! plays that, and passes what people ask for in Discord back to the tab. The
//! extension keeps the tab's queue and does its YouTube searches.
//! Web pages can't connect: browsers name the page in the Origin header, and
//! only extensions are let in.

use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use songbird::input::{Input, RawAdapter};
use symphonia::core::io::MediaSource;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{http, Message};

use crate::models::Song;

/// Where the extension looks for FeatherTune (see extension/tabAudio.ts).
pub const PORT: u16 = 47_823;

const SAMPLE_RATE: u32 = 48_000;
/// Bytes per stereo frame of 32-bit samples, and per millisecond of sound.
const FRAME: usize = 8;
const MILLISECOND: usize = SAMPLE_RATE as usize / 1000 * FRAME;
/// Sound collected before playing, so small hiccups aren't heard.
const CUSHION: usize = 200 * MILLISECOND;
/// More than this waiting means we've fallen behind; drop back to the cushion.
const TOO_FAR_BEHIND: usize = 700 * MILLISECOND;
/// The tab sends sound all the time, even when paused.
const SILENT_CONNECTION: Duration = Duration::from_secs(10);

/// Sound waiting to be played. Never makes its reader wait: when it runs dry,
/// silence fills in until there's a cushion again.
#[derive(Default)]
pub struct TabSound {
    state: Mutex<SoundState>,
}

#[derive(Default)]
struct SoundState {
    bytes: VecDeque<u8>,
    playing: bool,
    closed: bool,
}

impl TabSound {
    fn push(&self, samples: &[u8]) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        for pair in samples[..samples.len() / 4 * 4].chunks_exact(2) {
            let sample = f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32_768.0;
            state.bytes.extend(sample.to_le_bytes());
        }
        if state.bytes.len() > TOO_FAR_BEHIND {
            // Whole frames only, so left and right can't swap.
            let extra = (state.bytes.len() - CUSHION) / FRAME * FRAME;
            state.bytes.drain(..extra);
        }
    }

    fn close(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.closed = true;
        }
    }

    /// A track for songbird that plays from here on.
    pub fn input(self: &Arc<Self>) -> Input {
        RawAdapter::new(SoundReader(self.clone()), SAMPLE_RATE, 2).into()
    }
}

struct SoundReader(Arc<TabSound>);

impl Read for SoundReader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let Ok(mut state) = self.0.state.lock() else {
            return Ok(0);
        };
        if state.closed {
            return Ok(0);
        }
        if !state.playing && state.bytes.len() >= CUSHION {
            state.playing = true;
        }
        if state.playing && state.bytes.is_empty() {
            state.playing = false;
        }
        if !state.playing {
            let count = buffer.len().min(10 * MILLISECOND) / FRAME * FRAME;
            if count > 0 {
                buffer[..count].fill(0);
                return Ok(count);
            }
        }
        let count = buffer.len().min(state.bytes.len());
        for (to, from) in buffer.iter_mut().zip(state.bytes.drain(..count)) {
            *to = from;
        }
        Ok(count)
    }
}

impl Seek for SoundReader {
    fn seek(&mut self, _position: SeekFrom) -> io::Result<u64> {
        Err(io::ErrorKind::Unsupported.into())
    }
}

impl MediaSource for SoundReader {
    fn is_seekable(&self) -> bool {
        false
    }

    fn byte_len(&self) -> Option<u64> {
        None
    }
}

/// What the tab is playing, as the extension last reported it.
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(default)]
pub struct TabState {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub url: String,
    pub thumbnail: String,
    pub playing: bool,
    /// Whether this extension keeps a queue (0.12 and up); older ones only
    /// know play, pause, next and previous.
    pub queue: bool,
    pub upcoming: Vec<Song>,
    pub shuffle: bool,
}

/// Songs shown in Discord as up next, at most.
const MAX_UPCOMING: usize = 100;

fn clean_songs(songs: Vec<Song>) -> Vec<Song> {
    let short = |text: String| text.chars().take(300).collect::<String>();
    songs
        .into_iter()
        .filter(|song| {
            song.id.len() == 11
                && song.id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .take(MAX_UPCOMING)
        .map(|song| Song {
            webpage_url: format!("https://www.youtube.com/watch?v={}", song.id),
            title: short(song.title),
            artist: short(song.artist),
            duration: song.duration.filter(|d| d.is_finite() && *d > 0.0),
            thumbnail: song.thumbnail.filter(|url| url.starts_with("https://i.ytimg.com/")),
            id: song.id,
            ..Song::default()
        })
        .collect()
}

impl TabState {
    /// Keeps what the extension sent to sane sizes and real YouTube addresses.
    fn cleaned(mut self) -> Self {
        let shorten = |text: String| text.chars().take(300).collect::<String>();
        self.title = shorten(self.title);
        self.artist = shorten(self.artist);
        if !["https://www.youtube.com/", "https://music.youtube.com/"].iter().any(|site| self.url.starts_with(site)) {
            self.url.clear();
        }
        if !self.thumbnail.starts_with("https://i.ytimg.com/") {
            self.thumbnail.clear();
        }
        self.upcoming = clean_songs(self.upcoming);
        self
    }
}

/// Tells the tab to do something, or that FeatherTune is done with it.
#[derive(Clone, Debug, PartialEq)]
pub enum ToTab {
    /// For extensions without a queue.
    Command(&'static str),
    /// A change to the queue or the music, as src/room/host.ts names them.
    Request { action: &'static str, songs: Vec<Song>, position: Option<usize> },
    Search { id: u64, query: String },
    End(String),
}

/// One tab whose sound is coming in.
#[derive(Clone)]
pub struct Tab {
    pub id: u64,
    pub sound: Arc<TabSound>,
    to_tab: mpsc::UnboundedSender<ToTab>,
    /// Searches the extension hasn't answered yet.
    searches: Arc<Mutex<HashMap<u64, oneshot::Sender<Vec<Song>>>>>,
}

impl Tab {
    pub fn send(&self, message: ToTab) {
        let _ = self.to_tab.send(message);
    }

    /// Finds songs on YouTube through the extension: links in the text, or
    /// what a search for it shows.
    pub async fn search(&self, query: &str) -> Result<Vec<Song>, String> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let (sender, answer) = oneshot::channel();
        if let Ok(mut searches) = self.searches.lock() {
            searches.insert(id, sender);
        }
        self.send(ToTab::Search { id, query: query.into() });
        let answer = tokio::time::timeout(Duration::from_secs(15), answer).await;
        if let Ok(mut searches) = self.searches.lock() {
            searches.remove(&id);
        }
        match answer {
            Ok(Ok(songs)) => Ok(songs),
            _ => Err("the browser didn't answer. Try again.".into()),
        }
    }

    fn found(&self, id: u64, songs: Vec<Song>) {
        let search = self.searches.lock().ok().and_then(|mut searches| searches.remove(&id));
        if let Some(search) = search {
            let _ = search.send(clean_songs(songs));
        }
    }
}

/// What happens to tabs that connect.
pub trait Listener: Clone + Send + Sync + 'static {
    /// A tab wants to play. Returns where it will be heard, or why it can't.
    fn started(&self, tab: Tab, state: TabState) -> Result<String, String>;
    fn changed(&self, id: u64, state: TabState);
    fn ended(&self, id: u64);
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum FromTab {
    State(TabState),
    Found { id: u64, songs: Vec<Song> },
}

/// Accepts the extension's connections for as long as FeatherTune runs.
pub async fn serve(listener: TcpListener, tabs: impl Listener) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let tabs = tabs.clone();
                tokio::spawn(async move {
                    if let Err(error) = connection(stream, tabs).await {
                        log::info!("Browser tab sound: {error}");
                    }
                });
            }
            Err(error) => {
                log::warn!("Browser tab sound: could not accept a connection: {error}");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

/// Lets in browser extensions, and no web page.
fn only_extensions(request: &Request, response: Response) -> Result<Response, ErrorResponse> {
    let allowed = request
        .headers()
        .get("origin")
        .and_then(|origin| origin.to_str().ok())
        .is_some_and(|origin| origin.starts_with("chrome-extension://"));
    if allowed {
        return Ok(response);
    }
    let mut refusal = ErrorResponse::new(Some("Only the FeatherTune extension can connect.".into()));
    *refusal.status_mut() = http::StatusCode::FORBIDDEN;
    Err(refusal)
}

async fn connection(stream: TcpStream, tabs: impl Listener) -> Result<(), String> {
    static NEXT_ID: AtomicU64 = AtomicU64::new(1);
    let _ = stream.set_nodelay(true);
    let limits = WebSocketConfig::default()
        .max_message_size(Some(256 * 1024))
        .max_frame_size(Some(256 * 1024));
    let accept = tokio_tungstenite::accept_hdr_async_with_config(stream, only_extensions, Some(limits));
    let mut socket = tokio::time::timeout(Duration::from_secs(5), accept)
        .await
        .map_err(|_| "the connection never finished opening".to_string())?
        .map_err(|error| error.to_string())?;
    let (to_tab, mut from_app) = mpsc::unbounded_channel();
    let tab = Tab { id: NEXT_ID.fetch_add(1, Ordering::Relaxed), sound: Arc::default(), to_tab, searches: Arc::default() };
    let mut started = false;
    let result = loop {
        tokio::select! {
            message = tokio::time::timeout(SILENT_CONNECTION, socket.next()) => match message {
                Ok(Some(Ok(Message::Binary(samples)))) => {
                    if started {
                        tab.sound.push(&samples);
                    }
                }
                Ok(Some(Ok(Message::Text(text)))) => {
                    let state = match serde_json::from_str(&text) {
                        Ok(FromTab::State(state)) => state,
                        Ok(FromTab::Found { id, songs }) => {
                            tab.found(id, songs);
                            continue;
                        }
                        Err(error) => {
                            log::info!("Browser tab sound: unreadable message: {error}");
                            continue;
                        }
                    };
                    let state = state.cleaned();
                    if started {
                        tabs.changed(tab.id, state);
                        continue;
                    }
                    let answer = match tabs.started(tab.clone(), state) {
                        Ok(place) => {
                            started = true;
                            serde_json::json!({ "type": "ready", "place": place })
                        }
                        Err(problem) => serde_json::json!({ "type": "end", "problem": problem }),
                    };
                    let sent = socket.send(Message::text(answer.to_string())).await;
                    if !started {
                        break Ok(());
                    }
                    if let Err(error) = sent {
                        break Err(error.to_string());
                    }
                }
                Ok(Some(Ok(Message::Close(_))) | None) => break Ok(()),
                Ok(Some(Ok(_))) => {}
                Ok(Some(Err(error))) => break Err(error.to_string()),
                Err(_) => break Err("the tab stopped sending sound".into()),
            },
            Some(message) = from_app.recv() => {
                let (json, last) = match message {
                    ToTab::Command(command) => (serde_json::json!({ "type": "command", "command": command }), false),
                    ToTab::Request { action, songs, position } => (
                        serde_json::json!({ "type": "request", "action": action, "songs": songs, "position": position }),
                        false,
                    ),
                    ToTab::Search { id, query } => (serde_json::json!({ "type": "search", "id": id, "query": query }), false),
                    ToTab::End(problem) => (serde_json::json!({ "type": "end", "problem": problem }), true),
                };
                let sent = socket.send(Message::text(json.to_string())).await;
                if last {
                    break Ok(());
                }
                if let Err(error) = sent {
                    break Err(error.to_string());
                }
            }
        }
    };
    tab.sound.close();
    if started {
        tabs.ended(tab.id);
    }
    let _ = socket.close(None).await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    /// `milliseconds` of 16-bit stereo sound at one level.
    fn sound(milliseconds: usize, level: i16) -> Vec<u8> {
        level.to_le_bytes().repeat(milliseconds * 48 * 2)
    }

    fn read(sound: &Arc<TabSound>, milliseconds: usize) -> Vec<f32> {
        let mut bytes = vec![0; milliseconds * MILLISECOND];
        SoundReader(sound.clone()).read_exact(&mut bytes).unwrap();
        bytes.chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect()
    }

    #[test]
    fn plays_silence_until_enough_has_arrived() {
        let tab = Arc::new(TabSound::default());
        tab.push(&sound(100, 16_384));
        assert!(read(&tab, 50).iter().all(|sample| *sample == 0.0));
        tab.push(&sound(100, 16_384));
        assert!(read(&tab, 200).iter().all(|sample| *sample == 0.5));
        // Run dry: silence, not a stall.
        assert!(read(&tab, 50).iter().all(|sample| *sample == 0.0));
        tab.close();
        assert_eq!(SoundReader(tab).read(&mut [0; 64]).unwrap(), 0);
    }

    /// The whole way songbird takes: find the format, then decode packets,
    /// before any sound has arrived and after.
    #[test]
    fn songbird_can_play_it() {
        use songbird::input::codecs;
        use symphonia::core::audio::SampleBuffer;
        let tab = Arc::new(TabSound::default());
        let mut heard = Vec::new();
        tauri::async_runtime::block_on(async {
            let mut input = tab
                .input()
                .make_playable_async(codecs::get_codec_registry(), codecs::get_probe())
                .await
                .expect("playable");
            let parsed = input.parsed_mut().expect("parsed");
            for step in 0..200 {
                if step >= 50 {
                    tab.push(&sound(20, 16_384));
                }
                let packet = parsed.format.next_packet().expect("a packet");
                let decoded = parsed.decoder.decode(&packet).expect("decodes");
                assert_eq!((decoded.spec().rate, decoded.spec().channels.count()), (SAMPLE_RATE, 2));
                let mut buffer = SampleBuffer::<f32>::new(decoded.capacity() as u64, *decoded.spec());
                buffer.copy_interleaved_ref(decoded);
                heard.extend_from_slice(buffer.samples());
            }
        });
        let first = heard.iter().position(|sample| *sample != 0.0).expect("some sound");
        assert!(heard[first..].iter().all(|sample| *sample == 0.5), "gaps in the sound");
    }

    #[test]
    fn catches_up_when_too_far_behind() {
        let tab = Arc::new(TabSound::default());
        for _ in 0..20 {
            tab.push(&sound(100, 1));
        }
        assert!(tab.state.lock().unwrap().bytes.len() <= TOO_FAR_BEHIND);
    }

    #[derive(Clone, Default)]
    struct Recorder {
        tab: Arc<Mutex<Option<Tab>>>,
        log: Arc<Mutex<Vec<String>>>,
    }

    impl Listener for Recorder {
        fn started(&self, tab: Tab, state: TabState) -> Result<String, String> {
            if state.title == "refuse" {
                return Err("not in a call".into());
            }
            self.log.lock().unwrap().push(format!("started {}", state.title));
            *self.tab.lock().unwrap() = Some(tab);
            Ok("General".into())
        }
        fn changed(&self, _id: u64, state: TabState) {
            self.log.lock().unwrap().push(format!("changed {} {}{}", state.title, state.playing, state.upcoming.iter().map(|s| format!(" +{}", s.id)).collect::<String>()));
        }
        fn ended(&self, _id: u64) {
            self.log.lock().unwrap().push("ended".into());
        }
    }

    #[test]
    fn talks_to_the_extension_and_nobody_else() {
        tauri::async_runtime::block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = format!("ws://{}", listener.local_addr().unwrap());
            let recorder = Recorder::default();
            tokio::spawn(serve(listener, recorder.clone()));
            let request = |origin: &str| {
                let mut request = address.as_str().into_client_request().unwrap();
                request.headers_mut().insert("origin", origin.parse().unwrap());
                request
            };
            assert!(tokio_tungstenite::connect_async(request("https://evil.example")).await.is_err());
            assert!(tokio_tungstenite::connect_async(address.as_str()).await.is_err());

            let (mut refused, _) = tokio_tungstenite::connect_async(request("chrome-extension://abc")).await.unwrap();
            refused.send(Message::text(r#"{"type":"state","title":"refuse"}"#)).await.unwrap();
            assert!(refused.next().await.unwrap().unwrap().to_text().unwrap().contains("not in a call"));

            let (mut socket, _) = tokio_tungstenite::connect_async(request("chrome-extension://abc")).await.unwrap();
            socket.send(Message::text(r#"{"type":"state","title":"Song","playing":true}"#)).await.unwrap();
            assert!(socket.next().await.unwrap().unwrap().to_text().unwrap().contains("General"));
            socket.send(Message::binary(sound(250, 16_384))).await.unwrap();
            socket.send(Message::text(r#"{"type":"state","title":"Next","playing":false}"#)).await.unwrap();
            while recorder.log.lock().unwrap().len() < 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let tab = recorder.tab.lock().unwrap().clone().unwrap();
            assert!(read(&tab.sound, 100).iter().all(|sample| *sample == 0.5));
            tab.send(ToTab::Command("pause"));
            assert!(socket.next().await.unwrap().unwrap().to_text().unwrap().contains("pause"));
            let asked = tokio::spawn({
                let tab = tab.clone();
                async move { tab.search("a song").await }
            });
            let text = socket.next().await.unwrap().unwrap().to_text().unwrap().to_string();
            let search: serde_json::Value = serde_json::from_str(&text).unwrap();
            assert_eq!((&search["type"], &search["query"]), (&"search".into(), &"a song".into()));
            let answer = serde_json::json!({ "type": "found", "id": search["id"], "songs": [
                { "id": "dQw4w9WgXcQ", "title": "Found", "artist": "", "thumbnail": null, "duration": null, "playable": true },
                { "id": "../nonsense", "title": "Bad" },
            ] });
            socket.send(Message::text(answer.to_string())).await.unwrap();
            let found = asked.await.unwrap().unwrap();
            assert_eq!(found.len(), 1);
            assert_eq!(found[0].webpage_url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
            tab.send(ToTab::Request { action: "play", songs: found, position: None });
            assert!(socket.next().await.unwrap().unwrap().to_text().unwrap().contains("dQw4w9WgXcQ"));
            tab.send(ToTab::End(String::new()));
            assert!(socket.next().await.unwrap().unwrap().to_text().unwrap().contains("end"));
            while recorder.log.lock().unwrap().len() < 3 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            assert_eq!(*recorder.log.lock().unwrap(), ["started Song", "changed Next false", "ended"]);
        });
    }

    /// Stands in for the bot while testing the extension: writes the sound it
    /// gets to a file and pauses the tab halfway.
    /// `FT_TAB_WAV=<file> cargo test records_the_extension -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn records_the_extension() {
        let file = std::env::var("FT_TAB_WAV").expect("where to write the sound");
        tauri::async_runtime::block_on(async {
            let recorder = Recorder::default();
            let listener = TcpListener::bind(("127.0.0.1", PORT)).await.unwrap();
            tokio::spawn(serve(listener, recorder.clone()));
            eprintln!("waiting");
            for _ in 0..600 {
                if recorder.tab.lock().unwrap().is_some() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            let tab = recorder.tab.lock().unwrap().clone().expect("the extension connected");
            let mut heard = Vec::new();
            let mut clock = tokio::time::interval(Duration::from_millis(20));
            for tick in 0..800 {
                clock.tick().await;
                heard.extend(read(&tab.sound, 20));
                let request = |action, songs| tab.send(ToTab::Request { action, songs, position: None });
                match tick {
                    100 => {
                        let tab = tab.clone();
                        tokio::spawn(async move {
                            let songs = tab.search("https://youtu.be/BBBBBBBBBBB https://youtu.be/CCCCCCCCCCC").await.unwrap();
                            tab.send(ToTab::Request { action: "play", songs, position: None });
                        });
                    }
                    200 => request("skip", vec![]),
                    300 => request("pause", vec![]),
                    400 => request("resume", vec![]),
                    _ => {}
                }
            }
            tab.send(ToTab::End(String::new()));
            tokio::time::sleep(Duration::from_millis(500)).await;
            let bytes: Vec<u8> = heard.iter().flat_map(|sample| sample.to_le_bytes()).collect();
            std::fs::write(file, bytes).unwrap();
            eprintln!("{:?}", recorder.log.lock().unwrap());
        });
    }
}
