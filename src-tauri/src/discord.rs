//! FeatherTune's Discord bot.
//!
//! The bot sits in a server voice channel and plays whatever FeatherTune is
//! playing, so friends hear the music without a screen share. Anyone in the
//! server can add songs by posting a YouTube link with "play" in the message.
//! Discord does not let bots join DM calls, so this only works in servers.
//!
//! FeatherTune stays in charge of the queue: the page reports what it plays
//! (`discord_sync`) and the bot mirrors it; chat requests go to the page as
//! `discord-request` events and come back as ordinary queue changes.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serenity::all::{
    ButtonStyle, ComponentInteraction, CreateInteractionResponseMessage, EditInteractionResponse, Cache, ChannelId, ChannelType, Client, ComponentInteractionDataKind, Context,
    CreateActionRow, CreateAllowedMentions, CreateButton, CreateEmbed, CreateEmbedAuthor,
    CreateEmbedFooter, CreateInteractionResponse, CreateMessage, CreateSelectMenu,
    CreateSelectMenuKind, CreateSelectMenuOption, EditMessage, EventHandler, GatewayIntents,
    EmojiId, Guild, GuildId, Http, Interaction, Message, MessageId, ReactionType, Permissions, Ready, ShardManager,
    UnavailableGuild, UserId, VoiceState,
};
use serenity::async_trait;
use songbird::input::File as FileInput;
use songbird::tracks::{ReadyState, Track, TrackHandle};
use songbird::{CoreEvent, Event, EventContext, SerenityInit, Songbird};
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

use crate::models::{Chapter, Song};
use crate::tab_audio::{self, Tab, TabState, ToTab};
use crate::voice_stream::{self, Opened};
use crate::youtube;

/// How far the bot may drift from FeatherTune before it seeks to catch up.
const DRIFT_SECONDS: f64 = 3.0;
/// Resolved stream URLs stay valid for about six hours; reuse them for less.
const STREAM_TTL: Duration = Duration::from_secs(4 * 60 * 60);
/// Leave a voice channel after being alone in it this long.
const ALONE_TIMEOUT: Duration = Duration::from_secs(120);
/// Songs taken from one pasted playlist link.
const PLAYLIST_LIMIT: usize = 100;
/// The panel's accent colour, FeatherTune purple.
const PANEL_COLOUR: u32 = 0xA855F7;

/// The panel's button icons, drawn in FeatherTune purple. The bot uploads
/// them to its own Discord app the first time it connects. The `ft1_` prefix
/// is a version: redrawn icons get a new one so they upload afresh.
const ICONS: &[(&str, &[u8])] = &[
    ("ft1_previous", include_bytes!("../../branding/discord-icons/previous.png")),
    ("ft1_play", include_bytes!("../../branding/discord-icons/play.png")),
    ("ft1_pause", include_bytes!("../../branding/discord-icons/pause.png")),
    ("ft1_next", include_bytes!("../../branding/discord-icons/next.png")),
    ("ft1_chapter_previous", include_bytes!("../../branding/discord-icons/chapter_previous.png")),
    ("ft1_chapter_next", include_bytes!("../../branding/discord-icons/chapter_next.png")),
    ("ft1_stop", include_bytes!("../../branding/discord-icons/stop.png")),
    ("ft1_shuffle", include_bytes!("../../branding/discord-icons/shuffle.png")),
    ("ft1_shuffle_off", include_bytes!("../../branding/discord-icons/shuffle_off.png")),
    ("ft1_queue", include_bytes!("../../branding/discord-icons/queue.png")),
    ("ft1_playnext", include_bytes!("../../branding/discord-icons/playnext.png")),
    ("ft1_up", include_bytes!("../../branding/discord-icons/up.png")),
    ("ft1_down", include_bytes!("../../branding/discord-icons/down.png")),
    ("ft1_remove", include_bytes!("../../branding/discord-icons/remove.png")),
];

/// The uploaded icons the bot found, by name.
type Icons = HashMap<String, EmojiId>;

/// One of FeatherTune's icons, or a standard emoji until they're uploaded.
fn icon(icons: &Icons, key: &str, fallback: char) -> ReactionType {
    let name = format!("ft1_{key}");
    match icons.get(&name) {
        Some(id) => ReactionType::Custom {
            animated: false,
            id: *id,
            name: Some(name),
        },
        None => fallback.into(),
    }
}

#[derive(Clone)]
struct Session {
    cache: Arc<Cache>,
    http: Arc<Http>,
    shards: Arc<ShardManager>,
    voice: Arc<Songbird>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Off,
    Connecting,
    Online,
    Failed,
}

#[derive(Clone, Default)]
struct Connection {
    phase: Phase,
    message: Option<String>,
    bot_name: Option<String>,
    bot_id: Option<UserId>,
    app_id: Option<u64>,
    generation: u64,
}

struct Playing {
    song_id: String,
    handle: TrackHandle,
    /// Where in the song the track begins; its own position counts from there.
    starts_at: f64,
}

#[derive(Default)]
struct Mirror {
    track: Option<Playing>,
}

/// What FeatherTune is playing, as the page last reported it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerSnapshot {
    pub song: Option<Song>,
    pub playing: bool,
    pub position: f64,
    #[serde(default)]
    pub duration: f64,
    #[serde(default)]
    pub upcoming: Vec<Song>,
    #[serde(default)]
    pub shuffle: bool,
    /// The song's chapters, when it has any.
    #[serde(default)]
    pub chapters: Vec<Chapter>,
}

impl PlayerSnapshot {
    /// Where the song is by now, in seconds, for a report received at `received`.
    fn position_now(&self, received: Instant) -> f64 {
        let since = if self.playing { received.elapsed().as_secs_f64() } else { 0.0 };
        self.position + since
    }
}

/// Going back restarts a chapter that has played longer than this (seconds).
const CHAPTER_RESTART_SECONDS: f64 = 3.0;

/// The chapter playing at `position`.
fn chapter_at(chapters: &[Chapter], position: f64) -> usize {
    chapters.iter().rposition(|chapter| chapter.start <= position).unwrap_or(0)
}

/// Where a chapter command leads, or why it leads nowhere.
fn chapter_target(chapters: &[Chapter], position: f64, command: &Command) -> Result<usize, String> {
    if chapters.is_empty() {
        return Err("This song has no chapters.".into());
    }
    let current = chapter_at(chapters, position);
    match command {
        Command::NextChapter if current + 1 < chapters.len() => Ok(current + 1),
        Command::NextChapter => Err("This is the last chapter. `skip` goes to the next song.".into()),
        Command::PreviousChapter if position - chapters[current].start > CHAPTER_RESTART_SECONDS => Ok(current),
        Command::PreviousChapter => Ok(current.saturating_sub(1)),
        Command::Chapter(n) if (1..=chapters.len()).contains(n) => Ok(n - 1),
        _ => Err(format!("This song has chapters 1–{}; type `chapters` to see them.", chapters.len())),
    }
}

/// The chapter list for chat: from just before the current one, as many as fit.
fn chapter_lines(chapters: &[Chapter], position: f64) -> String {
    let current = chapter_at(chapters, position);
    let first = current.saturating_sub(3);
    let mut text = format!("**Chapters** ({}) — `chapter 5` jumps to one", chapters.len());
    if first > 0 {
        text.push_str(&format!("\n…{first} earlier"));
    }
    for (index, chapter) in chapters.iter().enumerate().skip(first) {
        // Leaves room under Discord's 2000 characters.
        if index >= first + 15 {
            text.push_str(&format!("\n…and {} more", chapters.len() - index));
            break;
        }
        let title = escape_markdown(&shorten(&chapter.title, 50));
        text.push_str(&format!("\n{}. `{}` ", index + 1, clock(chapter.start)));
        text.push_str(&if index == current { format!("**{title}** ◀") } else { title });
    }
    text
}

pub struct Discord {
    session: tokio::sync::Mutex<Option<Session>>,
    connection: StdMutex<Connection>,
    /// Held while the bot changes what it plays, so updates apply in order.
    mirror: tokio::sync::Mutex<Mirror>,
    voice: StdMutex<Option<(GuildId, ChannelId)>>,
    /// Leaving and joining again by itself after losing the connection.
    rejoining: std::sync::atomic::AtomicBool,
    snapshot: StdMutex<Option<(PlayerSnapshot, Instant)>>,
    streams: StdMutex<HashMap<String, (String, Instant)>>,
    /// A browser tab whose sound the bot plays instead of FeatherTune's music.
    tab: StdMutex<Option<(Tab, TabState)>>,
    /// The song the bot last couldn't open: its ID, when it may be tried
    /// again, and how many tries have failed.
    blocked: StdMutex<Option<(String, Instant, u32)>>,
    volume: StdMutex<f32>,
    /// Held while the panel message is posted or edited, so changes go in order.
    panel: tokio::sync::Mutex<Panel>,
    /// Who last used a command or button, shown under the panel.
    last_action: StdMutex<Option<String>>,
    icons: StdMutex<Icons>,
    /// The web app link for the panel's "Listen in browser" button.
    room_url: StdMutex<Option<String>>,
}

impl Default for Discord {
    fn default() -> Self {
        Self {
            session: tokio::sync::Mutex::new(None),
            connection: StdMutex::default(),
            mirror: tokio::sync::Mutex::default(),
            voice: StdMutex::default(),
            rejoining: Default::default(),
            snapshot: StdMutex::default(),
            streams: StdMutex::default(),
            tab: StdMutex::default(),
            blocked: StdMutex::default(),
            volume: StdMutex::new(0.5),
            panel: tokio::sync::Mutex::default(),
            last_action: StdMutex::default(),
            icons: StdMutex::default(),
            room_url: StdMutex::default(),
        }
    }
}

impl Discord {
    /// Remembers a stream URL the player resolved, so the bot can start the
    /// same song without asking YouTube again.
    pub fn remember_stream(&self, song_id: &str, url: &str) {
        if let Ok(mut streams) = self.streams.lock() {
            streams.retain(|_, (_, at)| at.elapsed() < STREAM_TTL);
            streams.insert(song_id.to_string(), (url.to_string(), Instant::now()));
        }
    }

    fn cached_stream(&self, song_id: &str) -> Option<String> {
        let streams = self.streams.lock().ok()?;
        streams
            .get(song_id)
            .filter(|(_, at)| at.elapsed() < STREAM_TTL)
            .map(|(url, _)| url.clone())
    }

    fn forget_stream(&self, song_id: &str) {
        if let Ok(mut streams) = self.streams.lock() {
            streams.remove(song_id);
        }
    }

    /// Whether to leave a song that failed alone for now. The player reports in
    /// every few seconds, and each report would otherwise ask YouTube again.
    fn is_blocked(&self, song_id: &str) -> bool {
        self.blocked.lock().is_ok_and(|blocked| {
            blocked.as_ref().is_some_and(|(id, until, _)| id == song_id && Instant::now() < *until)
        })
    }

    /// Notes that a song couldn't be opened. Returns true the first time, when
    /// it's worth telling the user.
    fn block(&self, song_id: &str, error: &str) -> bool {
        let Ok(mut blocked) = self.blocked.lock() else {
            return true;
        };
        let failures = match blocked.as_ref() {
            Some((id, _, failures)) if id == song_id => failures + 1,
            _ => 1,
        };
        let until = Instant::now() + retry_delay(error, failures);
        *blocked = Some((song_id.to_string(), until, failures));
        failures == 1
    }

    fn tab(&self) -> Option<(Tab, TabState)> {
        self.tab.lock().ok().and_then(|tab| tab.clone())
    }

    /// What people in Discord are hearing: the browser tab when one is
    /// playing, otherwise FeatherTune.
    fn showing(&self) -> Option<(PlayerSnapshot, Instant)> {
        let Some((_, state)) = self.tab() else {
            return self.snapshot();
        };
        let some = |text: String| (!text.is_empty()).then_some(text);
        let song = Song {
            id: some(state.id).unwrap_or_else(|| "tab".into()),
            title: some(state.title).unwrap_or_else(|| "Browser tab".into()),
            artist: state.artist,
            thumbnail: some(state.thumbnail),
            webpage_url: state.url,
            ..Song::default()
        };
        let snapshot = PlayerSnapshot {
            song: Some(song),
            playing: state.playing,
            upcoming: state.upcoming,
            shuffle: state.shuffle,
            ..PlayerSnapshot::default()
        };
        Some((snapshot, Instant::now()))
    }

    fn unblock(&self) {
        if let Ok(mut blocked) = self.blocked.lock() {
            *blocked = None;
        }
    }

    fn connection(&self) -> Connection {
        self.connection.lock().map(|c| c.clone()).unwrap_or_default()
    }

    fn update_connection(&self, change: impl FnOnce(&mut Connection)) {
        if let Ok(mut connection) = self.connection.lock() {
            change(&mut connection);
        }
    }

    fn voice(&self) -> Option<(GuildId, ChannelId)> {
        self.voice.lock().ok().and_then(|voice| *voice)
    }

    fn set_voice(&self, value: Option<(GuildId, ChannelId)>) {
        if let Ok(mut voice) = self.voice.lock() {
            *voice = value;
        }
    }

    fn snapshot(&self) -> Option<(PlayerSnapshot, Instant)> {
        self.snapshot.lock().ok().and_then(|s| s.clone())
    }

    fn icons(&self) -> Icons {
        self.icons.lock().map(|icons| icons.clone()).unwrap_or_default()
    }

    fn volume(&self) -> f32 {
        self.volume.lock().map(|v| *v).unwrap_or(0.5)
    }

    async fn session(&self) -> Option<Session> {
        self.session.lock().await.clone()
    }
}

// ---------------------------------------------------------------------------
// Status reported to the page

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceChannelInfo {
    id: String,
    name: String,
    listeners: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    id: String,
    name: String,
    channels: Vec<VoiceChannelInfo>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceInfo {
    server_id: String,
    server_name: String,
    channel_id: String,
    channel_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordStatus {
    configured: bool,
    enabled: bool,
    phase: &'static str,
    message: Option<String>,
    bot_name: Option<String>,
    invite_url: Option<String>,
    servers: Vec<ServerInfo>,
    voice: Option<VoiceInfo>,
    volume: f32,
    /// What a browser tab is playing through the bot, if one is.
    tab_title: Option<String>,
}

/// The permissions the bot asks for when it is added to a server.
fn bot_permissions() -> Permissions {
    Permissions::VIEW_CHANNEL
        | Permissions::SEND_MESSAGES
        | Permissions::EMBED_LINKS
        | Permissions::ADD_REACTIONS
        | Permissions::READ_MESSAGE_HISTORY
        | Permissions::CONNECT
        | Permissions::SPEAK
}

fn invite_url(app_id: u64) -> String {
    format!(
        "https://discord.com/oauth2/authorize?client_id={app_id}&scope=bot&permissions={}",
        bot_permissions().bits()
    )
}

/// A bot token starts with the bot's ID in base64, which is also its
/// application ID; that is enough to build the invite link before connecting.
fn app_id_from_token(token: &str) -> Option<u64> {
    let first = token.split('.').next()?;
    let bytes = base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(first.trim_end_matches('='))
        .ok()?;
    std::str::from_utf8(&bytes).ok()?.parse().ok()
}

fn looks_like_token(token: &str) -> bool {
    let parts: Vec<&str> = token.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|part| !part.is_empty())
        && token.len() >= 50
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn status_of(app: &AppHandle, session: Option<&Session>) -> DiscordStatus {
    let discord = app.state::<Discord>();
    let connection = discord.connection();
    let token = crate::read_setting(app, "discord_token").unwrap_or_default();
    let enabled = crate::read_setting(app, "discord_enabled").as_deref() == Some("true");
    let bot_id = connection.bot_id;
    let mut servers = Vec::new();
    let mut voice = None;
    let current = discord.voice();
    if let (Some(session), Phase::Online) = (session, connection.phase) {
        for guild_id in session.cache.guilds() {
            let Some(guild) = session.cache.guild(guild_id) else {
                continue;
            };
            let mut channels: Vec<_> = guild
                .channels
                .values()
                .filter(|channel| channel.kind == ChannelType::Voice)
                .collect();
            channels.sort_by_key(|channel| (channel.position, channel.id));
            let channels = channels
                .into_iter()
                .map(|channel| VoiceChannelInfo {
                    id: channel.id.to_string(),
                    name: channel.name.clone(),
                    listeners: listeners(&guild, channel.id, bot_id),
                })
                .collect();
            if let Some((voice_guild, voice_channel)) = current {
                if voice_guild == guild_id {
                    voice = Some(VoiceInfo {
                        server_id: guild_id.to_string(),
                        server_name: guild.name.clone(),
                        channel_id: voice_channel.to_string(),
                        channel_name: guild
                            .channels
                            .get(&voice_channel)
                            .map(|channel| channel.name.clone())
                            .unwrap_or_else(|| "Voice channel".into()),
                    });
                }
            }
            servers.push(ServerInfo {
                id: guild_id.to_string(),
                name: guild.name.clone(),
                channels,
            });
        }
        servers.sort_by_key(|server| server.name.to_lowercase());
    }
    DiscordStatus {
        configured: !token.is_empty(),
        enabled,
        phase: match connection.phase {
            Phase::Off => "off",
            Phase::Connecting => "connecting",
            Phase::Online => "online",
            Phase::Failed => "error",
        },
        message: connection.message,
        bot_name: connection.bot_name,
        invite_url: connection
            .app_id
            .or_else(|| app_id_from_token(&token))
            .map(invite_url),
        servers,
        voice,
        volume: discord.volume(),
        tab_title: discord.tab().map(|(_, state)| state.title),
    }
}

/// Display names of the people (not bots) in a voice channel.
fn listeners(guild: &Guild, channel: ChannelId, bot_id: Option<UserId>) -> Vec<String> {
    let mut names: Vec<String> = guild
        .voice_states
        .values()
        .filter(|state| state.channel_id == Some(channel) && Some(state.user_id) != bot_id)
        .filter_map(|state| {
            let member = state
                .member
                .as_ref()
                .or_else(|| guild.members.get(&state.user_id));
            match member {
                Some(member) if member.user.bot => None,
                Some(member) => Some(member.display_name().to_string()),
                None => Some("Someone".into()),
            }
        })
        .collect();
    names.sort_by_key(|name| name.to_lowercase());
    names
}

fn notify_status(app: &AppHandle) {
    let _ = app.emit("discord-status", ());
}

fn notice(app: &AppHandle, message: impl Into<String>) {
    let message = message.into();
    log::warn!("Discord: {message}");
    let _ = app.emit("discord-notice", message);
}

// ---------------------------------------------------------------------------
// Starting and stopping the bot

pub async fn start(app: AppHandle) {
    let discord = app.state::<Discord>();
    stop_session(&app).await;
    let token = crate::read_setting(&app, "discord_token").unwrap_or_default();
    if token.is_empty() {
        return;
    }
    if let Some(volume) = crate::read_setting(&app, "discord_volume")
        .and_then(|value| value.parse::<f32>().ok())
    {
        if let Ok(mut current) = discord.volume.lock() {
            *current = volume.clamp(0.0, 1.0);
        }
    }
    let mut generation = 0;
    discord.update_connection(|connection| {
        connection.generation += 1;
        generation = connection.generation;
        connection.phase = Phase::Connecting;
        connection.message = None;
    });
    notify_status(&app);

    let voice = Songbird::serenity();
    let intents = GatewayIntents::GUILDS
        | GatewayIntents::GUILD_VOICE_STATES
        | GatewayIntents::GUILD_MESSAGES
        | GatewayIntents::MESSAGE_CONTENT;
    let built = Client::builder(&token, intents)
        .event_handler(Handler { app: app.clone() })
        .register_songbird_with(voice.clone())
        .await;
    let mut client = match built {
        Ok(client) => client,
        Err(error) => {
            fail(&app, generation, &error);
            return;
        }
    };
    {
        let mut session = discord.session.lock().await;
        if discord.connection().generation != generation {
            return;
        }
        *session = Some(Session {
            cache: client.cache.clone(),
            http: client.http.clone(),
            shards: client.shard_manager.clone(),
            voice,
        });
    }
    let result = client.start().await;
    if let Err(error) = result {
        fail(&app, generation, &error);
    }
}

fn fail(app: &AppHandle, generation: u64, error: &serenity::Error) {
    let discord = app.state::<Discord>();
    let text = error.to_string();
    let lower = text.to_lowercase();
    let message = if lower.contains("disallowed") || lower.contains("intent") {
        "Discord refused the bot's permissions. In the Developer Portal, open your app → Bot and turn on “Message Content Intent”, then press Connect again.".to_string()
    } else if lower.contains("401")
        || lower.contains("unauthorized")
        || lower.contains("authentication")
    {
        "Discord rejected the bot token. Copy a fresh one from the Developer Portal (Bot → Reset Token) and save it again.".to_string()
    } else {
        format!("The bot could not connect to Discord: {text}")
    };
    log::warn!("Discord bot stopped: {text}");
    discord.update_connection(|connection| {
        if connection.generation == generation {
            connection.phase = Phase::Failed;
            connection.message = Some(message);
        }
    });
    notify_status(app);
}

async fn stop_session(app: &AppHandle) {
    let discord = app.state::<Discord>();
    discord.update_connection(|connection| {
        connection.generation += 1;
        connection.phase = Phase::Off;
        connection.message = None;
    });
    let session = discord.session.lock().await.take();
    end_tab(app, "The bot disconnected from Discord.");
    {
        let mut mirror = discord.mirror.lock().await;
        if let Some(playing) = mirror.track.take() {
            let _ = playing.handle.stop();
        }
    }
    if let Some(session) = session {
        if let Some((guild, _)) = discord.voice() {
            let _ = session.voice.remove(guild).await;
        }
        session.shards.shutdown_all().await;
    }
    discord.set_voice(None);
    notify_status(app);
}

// ---------------------------------------------------------------------------
// Voice

async fn join(app: &AppHandle, guild: GuildId, channel: ChannelId) -> Result<(), String> {
    let discord = app.state::<Discord>();
    let session = discord
        .session()
        .await
        .ok_or_else(|| "The bot is not connected to Discord.".to_string())?;
    if let Some((previous, _)) = discord.voice() {
        if previous != guild {
            let mut mirror = discord.mirror.lock().await;
            if let Some(playing) = mirror.track.take() {
                let _ = playing.handle.stop();
            }
            drop(mirror);
            let _ = session.voice.remove(previous).await;
            discord.set_voice(None);
        }
    }
    let call = session
        .voice
        .join(guild, channel)
        .await
        .map_err(|error| format!("Could not join the voice channel: {error}"))?;
    {
        let mut call = call.lock().await;
        // The bot only talks; it never needs to hear the channel.
        let _ = call.deafen(true).await;
        // The call object is kept between joins, so replace the old watcher.
        call.remove_all_global_events();
        call.add_global_event(
            Event::Core(CoreEvent::DriverDisconnect),
            LostConnection { app: app.clone(), guild, channel },
        );
    }
    discord.set_voice(Some((guild, channel)));
    {
        let mut panel = discord.panel.lock().await;
        if panel.guild != Some(guild) {
            // Until someone types a command, the panel lives in the voice
            // channel's own chat.
            panel.move_to(guild, channel);
        }
    }
    log::info!("Discord: joined voice channel {channel}");
    notify_status(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move { apply(&app).await });
    Ok(())
}

/// Hears when songbird gives up on a voice connection, such as after the
/// internet drops for a while. It tries a few times itself first.
struct LostConnection {
    app: AppHandle,
    guild: GuildId,
    channel: ChannelId,
}

#[async_trait]
impl songbird::EventHandler for LostConnection {
    async fn act(&self, context: &EventContext<'_>) -> Option<Event> {
        if let EventContext::DriverDisconnect(lost) = context {
            // No reason means the bot was asked to leave or move.
            if let Some(reason) = &lost.reason {
                log::warn!("Discord: lost the voice connection: {reason:?}");
                let (app, guild, channel) = (self.app.clone(), self.guild, self.channel);
                tauri::async_runtime::spawn(async move { rejoin(&app, guild, channel).await });
            }
        }
        None
    }
}

/// Seconds between tries to get back into a voice channel: about ten minutes.
const REJOIN_DELAYS: [u64; 12] = [3, 5, 10, 20, 30, 60, 60, 60, 60, 60, 120, 120];

async fn rejoin(app: &AppHandle, guild: GuildId, channel: ChannelId) {
    use std::sync::atomic::Ordering;
    let discord = app.state::<Discord>();
    if discord.rejoining.swap(true, Ordering::SeqCst) {
        return;
    }
    let mut back = false;
    for delay in REJOIN_DELAYS {
        // Being thrown out or moved also ends the connection; Discord says
        // so within this time, and then the bot shouldn't come back.
        discord.rejoining.store(false, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_secs(delay)).await;
        if discord.voice() != Some((guild, channel)) || discord.rejoining.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(session) = discord.session().await else {
            break;
        };
        if let Some(call) = session.voice.get(guild) {
            // Otherwise it believes it's still in the channel.
            let _ = tokio::time::timeout(Duration::from_secs(5), async {
                call.lock().await.leave().await
            })
            .await;
        }
        if let Some(playing) = discord.mirror.lock().await.track.take() {
            let _ = playing.handle.stop();
        }
        match join(app, guild, channel).await {
            Ok(()) => {
                log::info!("Discord: back in the voice channel");
                back = true;
                break;
            }
            Err(error) => log::warn!("Discord: {error}"),
        }
    }
    discord.rejoining.store(false, Ordering::SeqCst);
    if !back && discord.voice() == Some((guild, channel)) {
        leave(app).await;
        let _ = app.emit(
            "discord-notice",
            "The Discord bot lost its connection and couldn't get back into the voice channel.",
        );
    }
}

async fn leave(app: &AppHandle) {
    let discord = app.state::<Discord>();
    end_tab(app, "The bot left the voice channel.");
    {
        let mut mirror = discord.mirror.lock().await;
        if let Some(playing) = mirror.track.take() {
            let _ = playing.handle.stop();
        }
    }
    if let (Some(session), Some((guild, _))) = (discord.session().await, discord.voice()) {
        let _ = session.voice.remove(guild).await;
    }
    discord.set_voice(None);
    notify_status(app);
}

// ---------------------------------------------------------------------------
// A browser tab's sound, sent by the FeatherTune Rooms extension

#[derive(Clone)]
struct Tabs(AppHandle);

impl tab_audio::Listener for Tabs {
    fn started(&self, tab: Tab, state: TabState) -> Result<String, String> {
        let app = &self.0;
        let discord = app.state::<Discord>();
        if discord.voice().is_none() {
            return Err("The bot isn't in a voice channel. In FeatherTune, open Settings → Discord and press Join first.".into());
        }
        log::info!("Discord: playing a browser tab: “{}”", state.title);
        let _ = app.emit("discord-tab", &state.title);
        if let Ok(mut current) = discord.tab.lock() {
            if let Some((old, _)) = current.replace((tab, state)) {
                old.send(ToTab::End("Another tab took over.".into()));
            }
        }
        update_soon(app);
        Ok("Discord".into())
    }

    fn changed(&self, id: u64, state: TabState) {
        let discord = self.0.state::<Discord>();
        if let Ok(mut current) = discord.tab.lock() {
            match current.as_mut() {
                Some((tab, old)) if tab.id == id && *old != state => *old = state,
                _ => return,
            }
        }
        update_soon(&self.0);
    }

    fn ended(&self, id: u64) {
        let discord = self.0.state::<Discord>();
        if let Ok(mut current) = discord.tab.lock() {
            if current.as_ref().is_none_or(|(tab, _)| tab.id != id) {
                return;
            }
            *current = None;
        }
        log::info!("Discord: the browser tab ended");
        update_soon(&self.0);
    }
}

/// Makes the bot, its panel and the settings page match a change of tab.
fn update_soon(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        apply(&app).await;
        refresh_panel(&app).await;
        notify_status(&app);
    });
}

/// Lets go of the browser tab, telling its extension why.
fn end_tab(app: &AppHandle, reason: &str) {
    let tab = app.state::<Discord>().tab.lock().ok().and_then(|mut tab| tab.take());
    if let Some((tab, _)) = tab {
        tab.send(ToTab::End(reason.into()));
        update_soon(app);
    }
}

/// Waits for the extension's "Play this tab in Discord".
pub fn listen_for_tabs(app: &AppHandle) {
    if std::env::var_os("FEATHERTUNE_NO_DISCORD").is_some() {
        return;
    }
    let tabs = Tabs(app.clone());
    tauri::async_runtime::spawn(async move {
        // Another copy of FeatherTune may still be closing.
        for attempt in 0.. {
            match tokio::net::TcpListener::bind(("127.0.0.1", tab_audio::PORT)).await {
                Ok(listener) => return tab_audio::serve(listener, tabs).await,
                Err(error) if attempt == 0 => {
                    log::warn!("Browser tabs can't be played in Discord yet: {error}");
                }
                Err(_) => {}
            }
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    });
}

#[tauri::command]
pub async fn discord_end_tab(app: AppHandle) -> Result<DiscordStatus, String> {
    end_tab(&app, "Stopped from FeatherTune.");
    Ok(discord_status(app).await)
}

fn http_client() -> &'static reqwest012::Client {
    static CLIENT: OnceLock<reqwest012::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest012::Client::builder()
            .user_agent(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            )
            .connect_timeout(Duration::from_secs(15))
            .build()
            .expect("the HTTP client configuration is valid")
    })
}

/// How long to leave a song alone after its `failures`th failure in a row.
fn retry_delay(error: &str, failures: u32) -> Duration {
    const LONGEST: u64 = 10 * 60;
    if youtube::supports_official_player_fallback(error) {
        // Unavailable videos stay unavailable.
        return Duration::from_secs(LONGEST);
    }
    Duration::from_secs((15 << failures.saturating_sub(1).min(6)).min(LONGEST))
}

/// Opens a song at the position `target` gives, in seconds.
async fn open_song(app: &AppHandle, song: &Song, target: impl Fn() -> f64) -> Result<Opened, String> {
    let failed = |error: String| {
        if youtube::supports_official_player_fallback(&error) {
            format!(
                "“{}” can't be played in Discord: YouTube only offers it in its own player, \
                 which the bot can't use. If it's unavailable there too, try another upload; if \
                 it plays in your browser, use “Play this tab in Discord” in the extension.",
                song.title
            )
        } else {
            format!("“{}” can't be played in Discord: {error}", song.title)
        }
    };
    if let Some(path) = song.local_path.as_deref() {
        if std::path::Path::new(path).is_file() {
            let input = FileInput::new(path.to_string()).into();
            return voice_stream::ready(input, 0.0, target).await.map_err(failed);
        }
    }
    if song.webpage_url.is_empty() {
        return Err(format!("“{}” is a local file that no longer exists.", song.title));
    }
    let discord = app.state::<Discord>();
    if let Some(url) = discord.cached_stream(&song.id) {
        match voice_stream::open_url(http_client(), &url, &target).await {
            Ok(opened) => return Ok(opened),
            Err(error) => {
                // The URL has most likely expired; get a fresh one below.
                log::info!("Discord: reopening “{}”: {error}", song.title);
                discord.forget_stream(&song.id);
            }
        }
    }
    let cookies = crate::cookie_source(app);
    let stream = youtube::resolve_stream(app, &song.id, cookies.as_ref())
        .await
        .map_err(failed)?;
    let opened = voice_stream::open_url(http_client(), &stream.stream_url, &target)
        .await
        .map_err(failed)?;
    discord.remember_stream(&song.id, &stream.stream_url);
    Ok(opened)
}

/// Makes the bot play what FeatherTune is playing.
async fn apply(app: &AppHandle) {
    let discord = app.state::<Discord>();
    let mut mirror = discord.mirror.lock().await;
    let Some(session) = discord.session().await else {
        return;
    };
    let mut attempts = 0;
    loop {
        let Some((guild, _)) = discord.voice() else {
            return;
        };
        let Some(call) = session.voice.get(guild) else {
            log::warn!("Discord: no voice connection for the server");
            return;
        };
        if let Some((tab, _)) = discord.tab() {
            // A browser tab plays instead of FeatherTune's own music.
            let key = format!("tab:{}", tab.id);
            if let Some(playing) = &mirror.track {
                if playing.song_id == key && playing.handle.get_info().await.is_ok() {
                    return;
                }
                let _ = playing.handle.stop();
            }
            let track = Track::new(tab.sound.input()).volume(discord.volume());
            let handle = call.lock().await.play_only(track);
            mirror.track = Some(Playing { song_id: key, handle, starts_at: 0.0 });
            return;
        }
        if mirror.track.as_ref().is_some_and(|playing| playing.song_id.starts_with("tab:")) {
            if let Some(playing) = mirror.track.take() {
                let _ = playing.handle.stop();
            }
        }
        let Some((snapshot, received)) = discord.snapshot() else {
            log::info!("Discord: in voice, but FeatherTune hasn't reported a song yet");
            return;
        };
        let Some(song) = snapshot.song.clone() else {
            if let Some(playing) = mirror.track.take() {
                let _ = playing.handle.stop();
            }
            return;
        };

        if let Some(playing) = &mirror.track {
            if playing.song_id == song.id {
                let state = playing.handle.get_info().await;
                if let Ok(state) = state {
                    let _ = if snapshot.playing {
                        playing.handle.play()
                    } else {
                        playing.handle.pause()
                    };
                    let position = playing.starts_at + state.position.as_secs_f64();
                    let drift = position - snapshot.position_now(received);
                    if state.ready != ReadyState::Playable || drift.abs() <= DRIFT_SECONDS {
                        return;
                    }
                    // Someone skipped within the song: open it at the new
                    // spot below, while this one plays on until it's ready.
                }
                // Or the track ended or failed; start it again below.
            }
        }

        if mirror.track.as_ref().is_some_and(|playing| playing.song_id != song.id) {
            if let Some(playing) = mirror.track.take() {
                let _ = playing.handle.stop();
            }
        }
        if discord.is_blocked(&song.id) {
            return;
        }
        let began = Instant::now();
        // Asks afresh each time, so a skip made while it loads counts too.
        let target = || {
            let (latest, received) = discord
                .snapshot()
                .filter(|(latest, _)| latest.song.as_ref().is_some_and(|s| s.id == song.id))
                .unwrap_or_else(|| (snapshot.clone(), received));
            latest.position_now(received).max(0.0)
        };
        let opened = match open_song(app, &song, target).await {
            Ok(opened) => {
                discord.unblock();
                opened
            }
            Err(message) => {
                if discord.block(&song.id, &message) {
                    notice(app, message);
                } else {
                    log::warn!("Discord: still {message}");
                }
                return;
            }
        };
        // FeatherTune may have moved on while the stream was being found.
        let current = discord.snapshot();
        if current
            .as_ref()
            .and_then(|(snapshot, _)| snapshot.song.as_ref())
            .map(|song| &song.id)
            != Some(&song.id)
        {
            attempts += 1;
            if attempts > 5 {
                return;
            }
            continue;
        }
        // Or a browser tab took over meanwhile.
        if discord.tab().is_some() {
            continue;
        }
        let (snapshot, _) = current.expect("checked above");
        let mut track = Track::new(opened.input).volume(discord.volume());
        if !snapshot.playing {
            track = track.pause();
        }
        let handle = call.lock().await.play_only(track);
        log::info!(
            "Discord: playing “{}” from {:.1}s{}, ready in {:.1}s",
            song.title,
            opened.starts_at,
            if snapshot.playing { "" } else { " (paused)" },
            began.elapsed().as_secs_f64()
        );
        watch_for_failure(app, &handle, &song);
        report_progress(&handle, &song.title, opened.starts_at);
        mirror.track = Some(Playing {
            song_id: song.id.clone(),
            handle,
            starts_at: opened.starts_at,
        });
        return;
    }
}

/// Logs how a new track is doing a few seconds in, so a silent bot can be
/// told apart from one whose stream never loaded.
fn report_progress(handle: &TrackHandle, title: &str, starts_at: f64) {
    let (handle, title) = (handle.clone(), title.to_string());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(6)).await;
        match handle.get_info().await {
            Ok(state) => log::info!(
                "Discord: “{title}” after 6s: {:?}, {:?}, at {:.1}s, volume {}",
                state.playing,
                state.ready,
                starts_at + state.position.as_secs_f64(),
                state.volume
            ),
            Err(error) => log::warn!("Discord: “{title}” after 6s: {error:?}"),
        }
    });
}

/// An expired or refused stream URL makes the track error out; forget the
/// URL and try the song once more with a fresh one.
fn watch_for_failure(app: &AppHandle, handle: &TrackHandle, song: &Song) {
    struct Retry {
        app: AppHandle,
        song_id: String,
        title: String,
    }
    #[async_trait]
    impl songbird::EventHandler for Retry {
        async fn act(&self, context: &songbird::EventContext<'_>) -> Option<songbird::Event> {
            if let songbird::EventContext::Track(tracks) = context {
                for (state, _) in tracks.iter() {
                    log::warn!("Discord: “{}” failed: {:?}", self.title, state.playing);
                }
            }
            // Work elsewhere: the mirror lock may be held by code waiting on
            // songbird, which is what runs this handler.
            let (app, song_id, title) = (self.app.clone(), self.song_id.clone(), self.title.clone());
            tauri::async_runtime::spawn(async move {
                let discord = app.state::<Discord>();
                discord.forget_stream(&song_id);
                let retried = {
                    let mut mirror = discord.mirror.lock().await;
                    match &mirror.track {
                        Some(playing) if playing.song_id == song_id => {
                            mirror.track = None;
                            true
                        }
                        _ => false,
                    }
                };
                if retried {
                    log::warn!("Discord stream for “{title}” failed; fetching it again");
                    apply(&app).await;
                }
            });
            Some(songbird::Event::Cancel)
        }
    }
    let _ = handle.add_event(
        songbird::Event::Track(songbird::TrackEvent::Error),
        Retry {
            app: app.clone(),
            song_id: song.id.clone(),
            title: song.title.clone(),
        },
    );
}

// ---------------------------------------------------------------------------
// Now-playing panel
//
// One message the bot keeps up to date: cover art, a progress bar, what's up
// next, and buttons anyone in the server can press. It lives in the channel
// where someone last gave the bot a command (or the voice channel's own chat),
// and moves back to the bottom when a new song starts if chat has buried it.

#[derive(Default)]
struct Panel {
    guild: Option<GuildId>,
    channel: Option<ChannelId>,
    message: Option<MessageId>,
    /// Someone posted below the panel since it was last sent.
    buried: bool,
    shown: Option<PanelView>,
    /// Panels left behind in other channels, deleted on the next refresh.
    retired: Vec<(ChannelId, MessageId)>,
}

impl Panel {
    /// Points the panel at another channel; the old message is retired on
    /// the next refresh.
    fn move_to(&mut self, guild: GuildId, channel: ChannelId) {
        if self.channel != Some(channel) {
            if let (Some(old), Some(message)) = (self.channel, self.message.take()) {
                self.retired.push((old, message));
            }
            self.guild = Some(guild);
            self.channel = Some(channel);
            self.buried = true;
            self.shown = None;
        }
    }
}

/// Everything the panel shows, so an unchanged panel is never re-sent.
#[derive(Clone, Debug, PartialEq)]
struct PanelView {
    song: Option<Song>,
    playing: bool,
    duration: f64,
    upcoming: Vec<Song>,
    shuffle: bool,
    chapters: usize,
    /// Playing a browser tab, and whether its extension keeps a queue.
    tab: Option<bool>,
    footer: Option<String>,
    room_url: Option<String>,
}

fn panel_view(discord: &Discord) -> PanelView {
    let footer = discord.last_action.lock().ok().and_then(|a| a.clone());
    let room_url = discord.room_url.lock().ok().and_then(|url| url.clone());
    let tab = discord.tab().map(|(_, state)| state.queue);
    let room_url = if tab.is_some() { None } else { room_url };
    match discord.showing() {
        Some((snapshot, _)) => {
            // The song's own length; the page's is 0 until audio loads,
            // which would otherwise change the panel a moment after it posts.
            let duration = snapshot.song.as_ref().and_then(|s| s.duration).unwrap_or(0.0);
            PanelView {
                song: snapshot.song,
                playing: snapshot.playing,
                duration,
                upcoming: snapshot.upcoming,
                shuffle: snapshot.shuffle,
                chapters: snapshot.chapters.len(),
                tab,
                footer,
                room_url,
            }
        }
        None => PanelView {
            song: None,
            playing: false,
            duration: 0.0,
            upcoming: Vec::new(),
            shuffle: false,
            chapters: 0,
            tab,
            footer,
            room_url,
        },
    }
}

/// Shortens text to `limit` characters, ending in "…" when cut.
fn shorten(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut short: String = text.chars().take(limit.saturating_sub(1)).collect();
    short.push('…');
    short
}

/// The song's length. The panel only changes when something happens, so it
/// shows no moving position.
fn length_line(view: &PanelView) -> String {
    let mut parts = Vec::new();
    if view.duration > 0.0 {
        parts.push(format!("Length `{}`", clock(view.duration)));
    }
    if view.chapters > 0 {
        parts.push(format!("{} chapters", view.chapters));
    }
    parts.join(" · ")
}

fn up_next_lines(view: &PanelView) -> String {
    if view.upcoming.is_empty() && view.tab.is_some() {
        return "Playing from a browser tab, so YouTube picks what's next. Type `play <song or YouTube link>` to choose, or `stop` to end it.".into();
    }
    if view.upcoming.is_empty() {
        return "Nothing queued. Type `play <song or YouTube link>` to add one.".into();
    }
    let mut lines: Vec<String> = view
        .upcoming
        .iter()
        .take(3)
        .enumerate()
        .map(|(i, song)| format!("{}. {}", i + 1, shorten(&describe(song), 120)))
        .collect();
    if view.upcoming.len() > 3 {
        lines.push(format!("…and {} more", view.upcoming.len() - 3));
    }
    lines.join("\n")
}

fn panel_embed(view: &PanelView) -> CreateEmbed {
    let mut embed = CreateEmbed::new().colour(PANEL_COLOUR);
    match &view.song {
        Some(song) => {
            embed = embed
                .author(CreateEmbedAuthor::new(if view.playing {
                    "▶  Now playing"
                } else {
                    "⏸  Paused"
                }))
                .title(shorten(&song.title, 256))
                .description(format!(
                    "{}\n\n{}",
                    escape_markdown(&shorten(&song.artist, 200)),
                    length_line(view)
                ))
                .field("Up next", up_next_lines(view), false);
            if song.webpage_url.starts_with("https://") {
                embed = embed.url(&song.webpage_url);
            }
            if let Some(thumbnail) = song.thumbnail.as_deref().filter(|t| t.starts_with("https://")) {
                embed = embed.thumbnail(thumbnail);
            }
        }
        None => {
            embed = embed
                .author(CreateEmbedAuthor::new("FeatherTune"))
                .title("Nothing playing")
                .description("Type `play <song or YouTube link>` to start the music.");
        }
    }
    embed.footer(CreateEmbedFooter::new(
        view.footer.clone().unwrap_or_else(|| "Anyone here can use the buttons below".into()),
    ))
}

/// The same panel as plain text, for channels where the bot can't embed.
fn panel_text(view: &PanelView) -> String {
    let body = match &view.song {
        Some(song) => format!(
            "{} {}\n{}\n**Up next**\n{}",
            if view.playing { "▶️ **Now playing**" } else { "⏸️ **Paused**" },
            describe(song),
            length_line(view),
            up_next_lines(view)
        ),
        None => "**Nothing playing.** Type `play <song or YouTube link>` to start.".into(),
    };
    match &view.footer {
        Some(footer) => format!("{body}\n-# {}", escape_markdown(footer)),
        None => body,
    }
}

fn panel_buttons(view: &PanelView, icons: &Icons) -> Vec<CreateActionRow> {
    // With FeatherTune's purple icons every button stays grey so the icons
    // carry the colour; with standard emojis, colour marks play and shuffle.
    let custom = !icons.is_empty();
    let button = |id: &str, key: &str, emoji: char| {
        CreateButton::new(id).emoji(icon(icons, key, emoji)).style(ButtonStyle::Secondary)
    };
    let mut rows = vec![CreateActionRow::Buttons(vec![
        button("ft:previous", "previous", '⏮'),
        if view.playing {
            button("ft:toggle", "pause", '⏸')
        } else {
            button("ft:toggle", "play", '▶')
        }
        .style(if custom { ButtonStyle::Secondary } else { ButtonStyle::Primary }),
        button("ft:skip", "next", '⏭'),
        button("ft:stop", "stop", '⏹'),
        if view.shuffle {
            button("ft:shuffle", "shuffle", '🔀')
                .style(if custom { ButtonStyle::Secondary } else { ButtonStyle::Success })
        } else {
            button("ft:shuffle", "shuffle_off", '🔀')
        },
    ])];
    if view.tab == Some(false) {
        // An older extension has nothing to shuffle.
        if let Some(CreateActionRow::Buttons(buttons)) = rows.first_mut() {
            buttons.pop();
        }
    }
    if view.chapters > 0 {
        rows.push(CreateActionRow::Buttons(vec![
            button("ft:chapter:previous", "chapter_previous", '⏪').label("Previous chapter"),
            button("ft:chapter:next", "chapter_next", '⏩').label("Next chapter"),
        ]));
    }
    if !view.upcoming.is_empty() {
        let options = view
            .upcoming
            .iter()
            .take(10)
            .enumerate()
            .map(|(i, song)| {
                CreateSelectMenuOption::new(
                    shorten(&format!("{}. {}", i + 1, song.title), 100),
                    shorten(&format!("{i}:{}", song.id), 100),
                )
                .description(shorten(&song.artist, 100))
            })
            .collect();
        rows.push(CreateActionRow::SelectMenu(
            CreateSelectMenu::new("ft:jump", CreateSelectMenuKind::String { options })
                .placeholder("Jump to a song in the queue"),
        ));
    }
    // Edit queue, plus a link into the web app when a room is open.
    let mut extras = Vec::new();
    if !view.upcoming.is_empty() {
        extras.push(
            CreateButton::new("ft:edit")
                .emoji(icon(icons, "queue", '📝'))
                .label("Edit queue")
                .style(ButtonStyle::Secondary),
        );
    }
    if let Some(url) = &view.room_url {
        extras.push(CreateButton::new_link(url).emoji('🎧').label("Listen in browser"));
    }
    if !extras.is_empty() {
        rows.push(CreateActionRow::Buttons(extras));
    }
    rows
}

/// The private queue editor someone opens with "Edit queue": pick a song,
/// then move or remove it. Only the person who opened it sees it.
fn queue_editor(
    upcoming: &[Song],
    selected: Option<&str>,
    note: Option<&str>,
    icons: &Icons,
) -> (String, Vec<CreateActionRow>) {
    let selected = selected.filter(|id| upcoming.iter().any(|song| song.id == *id));
    let mut text = String::from("**Edit the queue** · only you can see this\n");
    if let Some(note) = note {
        text.push_str(&format!("{note}\n"));
    }
    if upcoming.is_empty() {
        text.push_str("\nNothing is queued.");
        return (text, Vec::new());
    }
    text.push('\n');
    for (i, song) in upcoming.iter().take(10).enumerate() {
        let line = shorten(&describe(song), 120);
        if Some(song.id.as_str()) == selected {
            text.push_str(&format!("**{}. ▸** {line}\n", i + 1));
        } else {
            text.push_str(&format!("{}. {line}\n", i + 1));
        }
    }
    if selected.is_none() {
        text.push_str("\nPick a song below, then choose what to do with it.");
    }
    let options = upcoming
        .iter()
        .take(10)
        .enumerate()
        .map(|(i, song)| {
            CreateSelectMenuOption::new(
                shorten(&format!("{}. {}", i + 1, song.title), 100),
                shorten(&format!("{i}:{}", song.id), 100),
            )
            .description(shorten(&song.artist, 100))
            .default_selection(Some(song.id.as_str()) == selected)
        })
        .collect();
    let id = selected.unwrap_or_default();
    let first = upcoming.first().map(|song| song.id.as_str()) == selected;
    let last = upcoming.iter().take(10).last().map(|song| song.id.as_str()) == selected;
    let action = |op: &str, key: &str, emoji: char, label: &str| {
        CreateButton::new(format!("ft:q:{op}:{id}"))
            .emoji(icon(icons, key, emoji))
            .label(label)
            .style(ButtonStyle::Secondary)
            .disabled(selected.is_none())
    };
    let rows = vec![
        CreateActionRow::SelectMenu(
            CreateSelectMenu::new("ft:q:pick", CreateSelectMenuKind::String { options })
                .placeholder("Pick a song"),
        ),
        CreateActionRow::Buttons(vec![
            action("next", "playnext", '⏫', "Play next").disabled(selected.is_none() || first),
            action("up", "up", '🔼', "Up").disabled(selected.is_none() || first),
            action("down", "down", '🔽', "Down").disabled(selected.is_none() || last),
            action("remove", "remove", '🗑', "Remove"),
            CreateButton::new("ft:q:clear")
                .label("Clear all")
                .style(ButtonStyle::Danger),
        ]),
    ];
    (text, rows)
}

/// Whether the bot may show embeds in a channel. Assumes yes when the
/// cache can't tell.
fn can_embed(session: &Session, guild: GuildId, channel: ChannelId, bot: Option<UserId>) -> bool {
    let Some(guild) = session.cache.guild(guild) else {
        return true;
    };
    let (Some(channel), Some(member)) =
        (guild.channels.get(&channel), bot.and_then(|bot| guild.members.get(&bot)))
    else {
        return true;
    };
    guild.user_permissions_in(channel, member).embed_links()
}

/// Brings the panel up to date: posts it, edits it, or retires it when the
/// bot leaves voice.
async fn refresh_panel(app: &AppHandle) {
    let discord = app.state::<Discord>();
    let Some(session) = discord.session().await else {
        return;
    };
    let mut panel = discord.panel.lock().await;
    let (Some(guild), Some(channel)) = (panel.guild, panel.channel) else {
        return;
    };
    let http = &session.http;
    for (old, message) in std::mem::take(&mut panel.retired) {
        let _ = old.delete_message(http, message).await;
    }

    if discord.voice().is_none() {
        if let Some(message) = panel.message.take() {
            let goodbye = EditMessage::new()
                .content("👋 Left the voice channel. Type `play <song>` to bring me back.")
                .embeds(Vec::new())
                .components(Vec::new());
            let _ = channel.edit_message(http, message, goodbye).await;
        }
        panel.shown = None;
        return;
    }

    let view = panel_view(&discord);
    // Only a change of song, play/pause, queue or last action updates it.
    if panel.shown.as_ref() == Some(&view) {
        return;
    }
    let new_song = panel.shown.as_ref().map(|s| s.song.as_ref().map(|s| &s.id))
        != Some(view.song.as_ref().map(|s| &s.id));
    let embeds = can_embed(&session, guild, channel, discord.connection().bot_id);
    let (content, embed) = if embeds {
        (String::new(), vec![panel_embed(&view)])
    } else {
        (panel_text(&view), Vec::new())
    };

    // Edit in place unless chat has buried it and a new song is starting.
    let mut sent = false;
    if let Some(message) = panel.message {
        if panel.buried && new_song {
            let _ = channel.delete_message(http, message).await;
            panel.message = None;
        } else {
            let edit = EditMessage::new()
                .content(content.clone())
                .embeds(embed.clone())
                .components(panel_buttons(&view, &discord.icons()));
            match channel.edit_message(http, message, edit).await {
                Ok(_) => sent = true,
                // Deleted by someone, most likely: post a fresh one below.
                Err(error) => {
                    log::info!("Discord: panel edit failed, reposting: {error}");
                    panel.message = None;
                }
            }
        }
    }
    if !sent {
        let message = CreateMessage::new()
            .content(content)
            .embeds(embed)
            .components(panel_buttons(&view, &discord.icons()))
            .allowed_mentions(CreateAllowedMentions::new());
        match channel.send_message(http, message).await {
            Ok(message) => {
                panel.message = Some(message.id);
                panel.buried = false;
            }
            Err(error) => {
                log::warn!("Discord: could not post the now-playing panel: {error}");
                // Don't retry every tick in a channel the bot can't post in.
                panel.channel = None;
                panel.guild = None;
                return;
            }
        }
    }
    panel.shown = Some(view);
}

/// Finds FeatherTune's button icons in the bot's Discord app, uploading any
/// that are missing, then redraws the panel with them.
async fn install_icons(app: AppHandle, http: Arc<Http>) {
    let existing = match http.get_application_emojis().await {
        Ok(existing) => existing,
        Err(error) => {
            log::warn!("Discord: could not list the bot's emojis, using standard ones: {error}");
            return;
        }
    };
    let mut icons: Icons = existing
        .into_iter()
        .filter(|emoji| emoji.name.starts_with("ft1_"))
        .map(|emoji| (emoji.name, emoji.id))
        .collect();
    for (name, png) in ICONS {
        if icons.contains_key(*name) {
            continue;
        }
        let upload = serde_json::json!({
            "name": name,
            "image": format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(png)
            ),
        });
        match http.create_application_emoji(&upload).await {
            Ok(emoji) => {
                icons.insert(emoji.name, emoji.id);
            }
            Err(error) => {
                log::warn!("Discord: could not upload the {name} icon: {error}");
                // Half a set would look odd; use standard emojis instead.
                return;
            }
        }
    }
    log::info!("Discord: {} button icons ready", icons.len());
    let discord = app.state::<Discord>();
    if let Ok(mut current) = discord.icons.lock() {
        *current = icons;
    }
    discord.panel.lock().await.shown = None;
    refresh_panel(&app).await;
}

/// Catches changes no event reports straight away, such as the bot leaving
/// voice, for as long as this session lasts. Sends nothing when nothing changed.
fn run_panel(app: AppHandle, generation: u64) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            if app.state::<Discord>().connection().generation != generation {
                return;
            }
            let discord = app.state::<Discord>();
            if discord.voice().is_none() && discord.tab().is_some() {
                end_tab(&app, "The bot left the voice channel.");
            }
            refresh_panel(&app).await;
        }
    });
}

// ---------------------------------------------------------------------------
// Chat commands

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Command {
    PlayLink(String),
    PlaySearch(String),
    Resume,
    Pause,
    Skip,
    Previous,
    Stop,
    NowPlaying,
    Queue,
    Leave,
    Help,
    /// Remove song N of Up next (counting from 1).
    Remove(usize),
    /// Move song N of Up next to place M (both counting from 1).
    Move(usize, usize),
    Clear,
    Shuffle,
    NextChapter,
    PreviousChapter,
    /// Jump to chapter N, counting from 1.
    Chapter(usize),
    Chapters,
    /// Listen to a listen-together room (None: what followed wasn't a room).
    JoinRoom(Option<String>),
    LeaveRoom,
}

/// The room in a pasted room link, or a bare room code, as the app reads them
/// (see `roomIdFromText` in src/room/protocol.ts).
pub fn room_id_from_text(text: &str) -> Option<String> {
    let text = text.trim().trim_matches(|c: char| matches!(c, '<' | '>'));
    let allowed = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    if let Some(at) = text.find("room=") {
        let id: String = text[at + 5..].chars().take_while(|c| allowed(*c)).collect();
        return (16..=64).contains(&id.len()).then_some(id);
    }
    let uppercase = text.chars().filter(char::is_ascii_uppercase).count();
    let looks_like_code = text.len() == 22
        && text.chars().all(allowed)
        && text.chars().any(|c| c.is_ascii_lowercase())
        && uppercase >= 1
        && (text.chars().any(|c| c.is_ascii_digit() || c == '_' || c == '-') || uppercase >= 4);
    looks_like_code.then(|| text.to_string())
}

fn youtube_link(text: &str) -> Option<String> {
    text.split_whitespace()
        .map(|word| word.trim_matches(|c: char| matches!(c, '<' | '>' | '(' | ')' | '"' | '\'' | '|')))
        .find(|word| {
            (word.starts_with("https://") || word.starts_with("http://"))
                && youtube::validate_youtube_url(word).is_ok()
        })
        .map(ToOwned::to_owned)
}

fn mentions_play(text: &str) -> bool {
    text.split(|c: char| !c.is_alphanumeric())
        .any(|word| word.eq_ignore_ascii_case("play"))
}

/// Reads a chat message. Links need "play" anywhere in the message; other
/// commands must be the whole message, optionally starting with `!`.
pub fn parse_command(content: &str) -> Option<Command> {
    let text = content.trim();
    let bare = text.trim_start_matches('!').trim();
    if let Some(rest) = bare.get(..5).filter(|verb| verb.eq_ignore_ascii_case("join ")).map(|_| &bare[5..]) {
        return Some(Command::JoinRoom(room_id_from_text(rest)));
    }
    if let Some(link) = youtube_link(text) {
        return mentions_play(text).then_some(Command::PlayLink(link));
    }
    let bare = text.trim_start_matches('!').trim();
    let lower = bare.to_lowercase();
    let numbers: Vec<usize> = lower
        .split(|c: char| c.is_whitespace() || c == '#')
        .filter_map(|word| word.parse().ok())
        .collect();
    let verb = lower.split_whitespace().next().unwrap_or_default();
    match (verb, numbers.as_slice()) {
        ("remove" | "rm" | "delete", [n]) if *n > 0 => return Some(Command::Remove(*n)),
        ("move" | "mv", [from, to]) if *from > 0 && *to > 0 => {
            return Some(Command::Move(*from, *to))
        }
        _ => {}
    }
    let words: Vec<&str> = lower.split_whitespace().collect();
    if let ["chapter", number] = words.as_slice() {
        if let Ok(number) = number.trim_start_matches('#').parse() {
            return Some(Command::Chapter(number));
        }
    }
    if let Some(query) = lower.strip_prefix("play ") {
        let query = bare[bare.len() - query.len()..].trim();
        return (!query.is_empty()).then(|| Command::PlaySearch(query.to_string()));
    }
    Some(match lower.as_str() {
        "play" | "resume" | "unpause" => Command::Resume,
        "pause" => Command::Pause,
        "skip" | "next" => Command::Skip,
        "back" | "previous" | "prev" => Command::Previous,
        "stop" => Command::Stop,
        "np" | "now playing" | "nowplaying" | "song" => Command::NowPlaying,
        "queue" | "q" | "up next" => Command::Queue,
        "leave room" | "leaveroom" | "leave the room" => Command::LeaveRoom,
        "leave" | "disconnect" | "dc" => Command::Leave,
        "clear" | "clear queue" => Command::Clear,
        "shuffle" => Command::Shuffle,
        "next chapter" | "skip chapter" | "chapter next" | "chapter skip" => Command::NextChapter,
        "previous chapter" | "prev chapter" | "back chapter" | "chapter previous" | "chapter prev"
        | "chapter back" => Command::PreviousChapter,
        "chapters" | "chapter" => Command::Chapters,
        _ if text.starts_with('!') && lower == "help" => Command::Help,
        "feathertune help" | "feathertune" => Command::Help,
        _ => return None,
    })
}

/// A link to a whole playlist rather than one video in it.
fn is_playlist_link(link: &str) -> bool {
    let Ok(url) = Url::parse(link) else {
        return false;
    };
    let has = |key: &str| url.query_pairs().any(|(name, _)| name == key);
    has("list") && !has("v") && !url.host_str().unwrap_or_default().contains("youtu.be")
}

fn escape_markdown(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '*' | '_' | '`' | '~' | '|' | '>' | '#' | '[' | ']') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}

fn describe(song: &Song) -> String {
    format!(
        "**{}** — {}",
        escape_markdown(&song.title),
        escape_markdown(&song.artist)
    )
}

fn clock(seconds: f64) -> String {
    let total = seconds.max(0.0) as u64;
    let (hours, minutes, secs) = (total / 3600, total / 60 % 60, total % 60);
    if hours > 0 {
        format!("{hours}:{minutes:02}:{secs:02}")
    } else {
        format!("{minutes}:{secs:02}")
    }
}

const HELP: &str = "**FeatherTune bot**\n\
• `play <YouTube link>` — add a song (playlist links work too)\n\
• `play <song name>` — search YouTube for it\n\
• `skip` · `back` · `pause` · `resume` · `stop`\n\
• `next chapter` · `previous chapter` · `chapter 3` · `chapters` — move around in long mixes\n\
• `np` — show the now-playing panel with buttons · `queue` — what's next\n\
• `remove 3` · `move 5 1` · `clear` · `shuffle` — edit Up next\n\
• `join <room link or code>` — play a listen-together room here, in sync with \
everyone in the browser · `leave room` — back to FeatherTune's own music\n\
• `leave` — disconnect from voice";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscordRequest {
    action: &'static str,
    songs: Vec<Song>,
    requested_by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    position: Option<usize>,
    /// For 'seek': where to go in the song, in seconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    seconds: Option<f64>,
}

/// Asks FeatherTune to listen to a room, or to stop.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RoomCommand {
    action: &'static str,
    room_id: Option<String>,
    requested_by: String,
}

struct Handler {
    app: AppHandle,
}

impl Handler {
    async fn say(&self, ctx: &Context, channel: ChannelId, text: impl Into<String>) {
        let message = CreateMessage::new()
            .content(text)
            .allowed_mentions(CreateAllowedMentions::new());
        if let Err(error) = channel.send_message(&ctx.http, message).await {
            log::warn!("Discord: could not reply: {error}");
        }
    }

    async fn react(&self, ctx: &Context, msg: &Message, emoji: char) {
        let _ = msg.react(&ctx.http, emoji).await;
    }

    fn request(&self, action: &'static str, songs: Vec<Song>, by: &str) {
        self.request_at(action, songs, by, None);
    }

    /// Sends a request to FeatherTune; `position` is the new place in Up next
    /// for a move, counting from 0.
    fn request_at(&self, action: &'static str, songs: Vec<Song>, by: &str, position: Option<usize>) {
        let tab = self.app.state::<Discord>().tab();
        if let Some((tab, _)) = tab.as_ref().filter(|(_, state)| action == "stop" || !state.queue) {
            let (command, what) = match action {
                "pause" => ("pause", "paused"),
                "resume" => ("play", "pressed play"),
                "skip" => ("next", "skipped"),
                "previous" => ("previous", "went back"),
                "stop" => ("", "stopped the browser tab"),
                // Queue changes would only surface once the tab is done.
                _ => return,
            };
            if let Ok(mut last) = self.app.state::<Discord>().last_action.lock() {
                *last = Some(format!("{} {what}", shorten(by, 40)));
            }
            if action == "stop" {
                tab.send(ToTab::Command("pause"));
                end_tab(&self.app, "Stopped from Discord.");
            } else {
                tab.send(ToTab::Command(command));
            }
            return;
        }
        let title = songs.first().map(|s| shorten(&s.title, 60)).unwrap_or_default();
        let what = match action {
            "playNext" => format!("moved {title} to play next"),
            "moveUp" => format!("moved {title} up"),
            "moveDown" => format!("moved {title} down"),
            "move" => format!("moved {title} to #{}", position.unwrap_or(0) + 1),
            "remove" => format!("removed {title}"),
            "clear" => "cleared the queue".into(),
            "shuffleOn" => "turned shuffle on".into(),
            "shuffleOff" => "turned shuffle off".into(),
            "play" if songs.len() > 1 => format!("added {} songs", songs.len()),
            "play" => format!("added {}", songs.first().map(|s| shorten(&s.title, 60)).unwrap_or_default()),
            "jump" => format!("jumped to {}", songs.first().map(|s| shorten(&s.title, 60)).unwrap_or_default()),
            "skip" => "skipped".into(),
            "previous" => "went back".into(),
            "pause" => "paused".into(),
            "resume" => "pressed play".into(),
            "stop" => "stopped the music".into(),
            other => other.to_string(),
        };
        if let Some((tab, _)) = tab {
            if let Ok(mut last) = self.app.state::<Discord>().last_action.lock() {
                *last = Some(format!("{} {what}", shorten(by, 40)));
            }
            tab.send(ToTab::Request { action, songs, position });
            return;
        }
        self.send_request(
            &what,
            DiscordRequest {
                action,
                songs,
                requested_by: by.to_string(),
                position,
                seconds: None,
            },
        );
    }

    /// Passes a request to FeatherTune and notes on the panel who did `what`.
    fn send_request(&self, what: &str, request: DiscordRequest) {
        if let Ok(mut last) = self.app.state::<Discord>().last_action.lock() {
            *last = Some(format!("{} {what}", shorten(&request.requested_by, 40)));
        }
        let _ = self.app.emit("discord-request", request);
    }

    /// Carries out a chapter command, or says why it can't.
    fn change_chapter(&self, command: &Command, by: &str) -> Result<(), String> {
        let discord = self.app.state::<Discord>();
        let playing = discord.showing().and_then(|(snapshot, received)| {
            let position = snapshot.position_now(received);
            snapshot.song.map(|song| (song, snapshot.chapters, position))
        });
        let Some((song, chapters, position)) = playing else {
            return Err("Nothing is playing.".into());
        };
        let chapter = &chapters[chapter_target(&chapters, position, command)?];
        // Count from the new spot at once, so pressing twice moves twice.
        if let Ok(mut current) = discord.snapshot.lock() {
            if let Some((snapshot, received)) = current.as_mut() {
                snapshot.position = chapter.start;
                *received = Instant::now();
            }
        }
        self.send_request(
            &format!("went to chapter {}", shorten(&chapter.title, 60)),
            DiscordRequest {
                action: "seek",
                songs: vec![song],
                requested_by: by.to_string(),
                position: None,
                seconds: Some(chapter.start),
            },
        );
        Ok(())
    }

    /// Handles the private queue editor's menu and buttons.
    async fn edit_queue(&self, ctx: &Context, press: &ComponentInteraction, by: &str) {
        let icons = self.app.state::<Discord>().icons();
        let upcoming = self
            .app
            .state::<Discord>()
            .showing()
            .map(|(snapshot, _)| snapshot.upcoming)
            .unwrap_or_default();
        let custom_id = press.data.custom_id.as_str();
        let reply = |text: String, rows: Vec<CreateActionRow>, fresh: bool| {
            let message = CreateInteractionResponseMessage::new().content(text).components(rows);
            if fresh {
                CreateInteractionResponse::Message(message.ephemeral(true))
            } else {
                CreateInteractionResponse::UpdateMessage(message)
            }
        };
        let response = match custom_id {
            "ft:edit" => {
                let (text, rows) = queue_editor(&upcoming, None, None, &icons);
                reply(text, rows, true)
            }
            "ft:q:pick" => {
                let ComponentInteractionDataKind::StringSelect { values } = &press.data.kind else {
                    return;
                };
                let id = values.first().and_then(|v| v.split_once(':')).map(|(_, id)| id);
                let (text, rows) = queue_editor(&upcoming, id, None, &icons);
                reply(text, rows, false)
            }
            _ => {
                // ft:q:<op>:<song id>, or ft:q:clear
                let mut parts = custom_id.splitn(4, ':').skip(2);
                let op = parts.next().unwrap_or_default();
                let id = parts.next().unwrap_or_default();
                let song = upcoming.iter().find(|song| song.id == id).cloned();
                let (action, keep, note) = match (op, song) {
                    ("clear", _) => ("clear", None, "🗑 Cleared Up next.".to_string()),
                    ("next", Some(song)) => ("playNext", Some(song.id.clone()), format!("⏫ {} plays next.", describe(&song))),
                    ("up", Some(song)) => ("moveUp", Some(song.id.clone()), format!("🔼 Moved {} up.", describe(&song))),
                    ("down", Some(song)) => ("moveDown", Some(song.id.clone()), format!("🔽 Moved {} down.", describe(&song))),
                    ("remove", Some(song)) => ("remove", None, format!("🗑 Removed {}.", describe(&song))),
                    _ => {
                        let (text, rows) = queue_editor(&upcoming, None, Some("That song isn't in Up next any more."), &icons);
                        let _ = press.create_response(&ctx.http, reply(text, rows, false)).await;
                        return;
                    }
                };
                let songs = upcoming.iter().find(|song| song.id == id).cloned().into_iter().collect();
                self.request(action, songs, by);
                if let Err(error) = press.create_response(&ctx.http, CreateInteractionResponse::Acknowledge).await {
                    log::warn!("Discord: could not answer the queue editor: {error}");
                    return;
                }
                // Redraw once FeatherTune has reported the new queue.
                let (app, http, press) = (self.app.clone(), ctx.http.clone(), press.clone());
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(900)).await;
                    let upcoming = app
                        .state::<Discord>()
                        .showing()
                        .map(|(snapshot, _)| snapshot.upcoming)
                        .unwrap_or_default();
                    let icons = app.state::<Discord>().icons();
                    let (text, rows) = queue_editor(&upcoming, keep.as_deref(), Some(&note), &icons);
                    let edit = EditInteractionResponse::new().content(text).components(rows);
                    if let Err(error) = press.edit_response(&http, edit).await {
                        log::warn!("Discord: could not redraw the queue editor: {error}");
                    }
                    refresh_panel(&app).await;
                });
                return;
            }
        };
        if let Err(error) = press.create_response(&ctx.http, response).await {
            log::warn!("Discord: could not open the queue editor: {error}");
        }
    }

    /// Joins the voice channel of whoever asked, unless the bot is already in
    /// a voice channel of this server.
    async fn ensure_voice(&self, ctx: &Context, guild: GuildId, user: UserId) -> Result<(), String> {
        let discord = self.app.state::<Discord>();
        if matches!(discord.voice(), Some((current, _)) if current == guild) {
            return Ok(());
        }
        let channel = ctx
            .cache
            .guild(guild)
            .and_then(|guild| guild.voice_states.get(&user).and_then(|state| state.channel_id));
        match channel {
            Some(channel) => join(&self.app, guild, channel).await,
            None => Err("Join a voice channel first, then ask again.".into()),
        }
    }

    async fn play(&self, ctx: &Context, msg: &Message, guild: GuildId, command: Command) {
        if matches!(&command, Command::PlaySearch(query) if query.starts_with("http")) {
            self.say(ctx, msg.channel_id, "Only YouTube links work. Paste a youtube.com or youtu.be link, or `play` followed by a song name.").await;
            return;
        }
        if let Err(message) = self.ensure_voice(ctx, guild, msg.author.id).await {
            self.say(ctx, msg.channel_id, message).await;
            return;
        }
        let typing = msg.channel_id.start_typing(&ctx.http);
        let cookies = crate::cookie_source(&self.app);
        let tab = self.app.state::<Discord>().tab().map(|(tab, _)| tab);
        let found = match &command {
            // The browser finds songs for its own tab, without the lookups
            // YouTube likes to limit.
            Command::PlayLink(query) | Command::PlaySearch(query)
                if tab.is_some() && !is_playlist_link(query) =>
            {
                let tab = tab.expect("checked above");
                tab.search(query).await.map(|mut songs| {
                    songs.truncate(1);
                    (None, songs)
                })
            }
            Command::PlayLink(link) if is_playlist_link(link) => {
                youtube::playlist_songs(&self.app, link, cookies.as_ref())
                    .await
                    .map(|(name, mut songs)| {
                        songs.truncate(PLAYLIST_LIMIT);
                        (Some(name), songs)
                    })
            }
            Command::PlayLink(query) | Command::PlaySearch(query) => {
                youtube::search(&self.app, query, 1, 0, cookies.as_ref())
                    .await
                    .map(|mut songs| {
                        songs.truncate(1);
                        (None, songs)
                    })
            }
            _ => return,
        };
        typing.stop();
        let (playlist, songs) = match found {
            Ok(found) => found,
            Err(error) => {
                self.say(ctx, msg.channel_id, format!("Couldn't find that on YouTube: {error}"))
                    .await;
                return;
            }
        };
        let Some(first) = songs.first().cloned() else {
            self.say(ctx, msg.channel_id, "YouTube didn't return any songs for that.").await;
            return;
        };
        let idle = !self
            .app
            .state::<Discord>()
            .showing()
            .is_some_and(|(snapshot, _)| snapshot.song.is_some() && snapshot.playing);
        let count = songs.len();
        self.request("play", songs, msg.author.display_name());
        let text = match (playlist, idle) {
            (Some(name), _) => format!(
                "Added {count} songs from **{}**.",
                escape_markdown(&name)
            ),
            (None, true) => format!("▶️ Playing {}", describe(&first)),
            (None, false) => format!("➕ Queued {}", describe(&first)),
        };
        self.say(ctx, msg.channel_id, text).await;
    }

    async fn now_playing(&self, ctx: &Context, msg: &Message) {
        let snapshot = self.app.state::<Discord>().showing();
        let text = match snapshot {
            Some((snapshot, received)) if snapshot.song.is_some() => {
                let song = snapshot.song.as_ref().expect("checked above");
                let position = snapshot.position
                    + if snapshot.playing {
                        received.elapsed().as_secs_f64()
                    } else {
                        0.0
                    };
                let length = if snapshot.duration > 0.0 {
                    format!(" / {}", clock(snapshot.duration))
                } else {
                    String::new()
                };
                format!(
                    "{} {} ({}{length})",
                    if snapshot.playing { "▶️" } else { "⏸️" },
                    describe(song),
                    clock(position)
                )
            }
            _ => "Nothing is playing.".into(),
        };
        self.say(ctx, msg.channel_id, text).await;
    }

    async fn queue(&self, ctx: &Context, msg: &Message) {
        let snapshot = self.app.state::<Discord>().showing();
        let upcoming = snapshot.map(|(snapshot, _)| snapshot.upcoming).unwrap_or_default();
        let text = if upcoming.is_empty() {
            "Nothing else is queued. Post a YouTube link with “play” to add one.".to_string()
        } else {
            let lines: Vec<String> = upcoming
                .iter()
                .take(10)
                .enumerate()
                .map(|(index, song)| format!("{}. {}", index + 1, describe(song)))
                .collect();
            format!("**Up next**\n{}", lines.join("\n"))
        };
        self.say(ctx, msg.channel_id, text).await;
    }
}

#[async_trait]
impl EventHandler for Handler {
    async fn ready(&self, ctx: Context, ready: Ready) {
        let discord = self.app.state::<Discord>();
        discord.update_connection(|connection| {
            connection.phase = Phase::Online;
            connection.message = None;
            connection.bot_name = Some(ready.user.name.clone());
            connection.bot_id = Some(ready.user.id);
            connection.app_id = Some(ready.application.id.get());
        });
        log::info!("Discord bot online as {}", ready.user.name);
        notify_status(&self.app);
        run_panel(self.app.clone(), discord.connection().generation);
        ctx.http.set_application_id(ready.application.id);
        tauri::async_runtime::spawn(install_icons(self.app.clone(), ctx.http.clone()));
    }

    async fn interaction_create(&self, ctx: Context, interaction: Interaction) {
        let Interaction::Component(press) = interaction else {
            return;
        };
        let by = press
            .member
            .as_ref()
            .map(|member| member.display_name().to_string())
            .unwrap_or_else(|| press.user.display_name().to_string());
        let discord = self.app.state::<Discord>();
        let snapshot = discord.showing().map(|(snapshot, _)| snapshot);
        if press.data.custom_id == "ft:edit" || press.data.custom_id.starts_with("ft:q:") {
            self.edit_queue(&ctx, &press, &by).await;
            return;
        }
        match press.data.custom_id.as_str() {
            id @ ("ft:chapter:next" | "ft:chapter:previous") => {
                let command = if id == "ft:chapter:next" { Command::NextChapter } else { Command::PreviousChapter };
                if let Err(message) = self.change_chapter(&command, &by) {
                    // Only the person who pressed it sees why nothing happened.
                    let reply = CreateInteractionResponseMessage::new().content(message).ephemeral(true);
                    let _ = press.create_response(&ctx.http, CreateInteractionResponse::Message(reply)).await;
                    return;
                }
            }
            "ft:shuffle" => {
                let on = snapshot.is_some_and(|s| s.shuffle);
                self.request(if on { "shuffleOff" } else { "shuffleOn" }, Vec::new(), &by);
            }
            "ft:previous" => self.request("previous", Vec::new(), &by),
            "ft:skip" => self.request("skip", Vec::new(), &by),
            "ft:stop" => self.request("stop", Vec::new(), &by),
            "ft:toggle" => {
                let playing = snapshot.is_some_and(|s| s.playing);
                self.request(if playing { "pause" } else { "resume" }, Vec::new(), &by);
            }
            "ft:jump" => {
                let ComponentInteractionDataKind::StringSelect { values } = &press.data.kind else {
                    return;
                };
                let wanted = values.first().and_then(|v| v.split_once(':')).map(|(_, id)| id);
                let song = snapshot
                    .and_then(|s| s.upcoming.into_iter().find(|song| Some(song.id.as_str()) == wanted));
                if let Some(song) = song {
                    self.request("jump", vec![song], &by);
                }
            }
            _ => return,
        }
        if let Err(error) = press.create_response(&ctx.http, CreateInteractionResponse::Acknowledge).await {
            log::warn!("Discord: could not answer a button press: {error}");
        }
        // Show who pressed it straight away; the song change follows when
        // FeatherTune reports back.
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move { refresh_panel(&app).await });
    }

    async fn guild_create(&self, _ctx: Context, _guild: Guild, _is_new: Option<bool>) {
        notify_status(&self.app);
    }

    async fn guild_delete(&self, _ctx: Context, incomplete: UnavailableGuild, _full: Option<Guild>) {
        let discord = self.app.state::<Discord>();
        if matches!(discord.voice(), Some((guild, _)) if guild == incomplete.id) {
            leave(&self.app).await;
        }
        notify_status(&self.app);
    }

    async fn voice_state_update(&self, ctx: Context, _old: Option<VoiceState>, new: VoiceState) {
        let discord = self.app.state::<Discord>();
        let bot_id = discord.connection().bot_id;
        if Some(new.user_id) == bot_id {
            // Someone moved or disconnected the bot from Discord itself.
            match (new.guild_id, new.channel_id) {
                (Some(guild), Some(channel)) => discord.set_voice(Some((guild, channel))),
                // Our own leaving, on the way back in.
                _ if discord.rejoining.load(std::sync::atomic::Ordering::SeqCst) => {}
                _ => {
                    let mut mirror = discord.mirror.lock().await;
                    if let Some(playing) = mirror.track.take() {
                        let _ = playing.handle.stop();
                    }
                    discord.set_voice(None);
                }
            }
        }
        if let Some((guild, channel)) = discord.voice() {
            let alone = ctx
                .cache
                .guild(guild)
                .map(|guild| listeners(&guild, channel, bot_id).is_empty())
                .unwrap_or(false);
            if alone {
                let app = self.app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(ALONE_TIMEOUT).await;
                    let discord = app.state::<Discord>();
                    let Some(session) = discord.session().await else {
                        return;
                    };
                    let still_alone = discord.voice() == Some((guild, channel))
                        && session
                            .cache
                            .guild(guild)
                            .map(|guild| listeners(&guild, channel, bot_id).is_empty())
                            .unwrap_or(false);
                    if still_alone {
                        leave(&app).await;
                    }
                });
            }
        }
        notify_status(&self.app);
    }

    async fn message(&self, ctx: Context, msg: Message) {
        let Some(guild) = msg.guild_id else {
            return;
        };
        let discord = self.app.state::<Discord>();
        {
            let mut panel = discord.panel.lock().await;
            if panel.channel == Some(msg.channel_id) && panel.message != Some(msg.id) {
                panel.buried = true;
            }
        }
        if msg.author.bot {
            return;
        }
        let Some(command) = parse_command(&msg.content) else {
            return;
        };
        // The panel follows whoever is talking to the bot.
        discord.panel.lock().await.move_to(guild, msg.channel_id);
        let by = msg.author.display_name().to_string();
        let works_with_tab = matches!(
            command,
            Command::Resume
                | Command::Pause
                | Command::Skip
                | Command::Previous
                | Command::Stop
                | Command::NowPlaying
                | Command::Leave
                | Command::Help
        );
        if let Some((_, state)) = discord.tab() {
            if !state.queue && !works_with_tab {
                self.say(&ctx, msg.channel_id, "The browser playing here has an older FeatherTune extension, so only `pause`, `resume`, `skip`, `back` and `stop` work. Update the extension to add songs to its queue.").await;
                return;
            }
            if matches!(command, Command::JoinRoom(Some(_))) {
                self.say(&ctx, msg.channel_id, "A browser tab is playing here. `stop` it first, then join the room.").await;
                return;
            }
        }
        match command {
            Command::PlayLink(_) | Command::PlaySearch(_) => {
                self.play(&ctx, &msg, guild, command).await
            }
            Command::Resume => {
                self.request("resume", Vec::new(), &by);
                self.react(&ctx, &msg, '▶').await;
            }
            Command::Pause => {
                self.request("pause", Vec::new(), &by);
                self.react(&ctx, &msg, '⏸').await;
            }
            Command::Skip => {
                self.request("skip", Vec::new(), &by);
                self.react(&ctx, &msg, '⏭').await;
            }
            Command::Previous => {
                self.request("previous", Vec::new(), &by);
                self.react(&ctx, &msg, '⏮').await;
            }
            Command::Stop => {
                self.request("stop", Vec::new(), &by);
                self.react(&ctx, &msg, '⏹').await;
            }
            Command::NowPlaying => {
                if discord.voice().is_some() {
                    // Post a fresh panel at the bottom of the chat.
                    {
                        let mut panel = discord.panel.lock().await;
                        if let (Some(channel), Some(message)) = (panel.channel, panel.message.take()) {
                            let _ = channel.delete_message(&ctx.http, message).await;
                        }
                        panel.shown = None;
                    }
                    refresh_panel(&self.app).await;
                } else {
                    self.now_playing(&ctx, &msg).await
                }
            }
            Command::Queue => self.queue(&ctx, &msg).await,
            Command::Leave => {
                if self.app.state::<Discord>().voice().is_some() {
                    leave(&self.app).await;
                    self.react(&ctx, &msg, '👋').await;
                }
            }
            Command::Help => self.say(&ctx, msg.channel_id, HELP).await,
            Command::Remove(_) | Command::Move(..) => {
                let upcoming = discord
                    .showing()
                    .map(|(snapshot, _)| snapshot.upcoming)
                    .unwrap_or_default();
                let (n, target) = match command {
                    Command::Remove(n) => (n, None),
                    Command::Move(from, to) => (from, Some(to)),
                    _ => unreachable!(),
                };
                let Some(song) = upcoming.get(n - 1).cloned() else {
                    let text = if upcoming.is_empty() {
                        "Nothing is queued.".to_string()
                    } else {
                        format!("There's no song #{n}. Up next has songs 1–{}; type `queue` to see them.", upcoming.len())
                    };
                    self.say(&ctx, msg.channel_id, text).await;
                    return;
                };
                match target {
                    None => self.request("remove", vec![song], &by),
                    Some(to) => {
                        let to = to.min(upcoming.len());
                        self.request_at("move", vec![song], &by, Some(to - 1));
                    }
                }
                self.react(&ctx, &msg, '✅').await;
            }
            Command::JoinRoom(None) => {
                self.say(&ctx, msg.channel_id, "That doesn't look like a room. Paste the whole room link (fancyducky.github.io/FeatherTune/#room=…) or just its code, like `join Ku0DMt8cgNPWq12uBPYnPg`.").await;
            }
            Command::JoinRoom(Some(room)) => {
                if let Err(message) = self.ensure_voice(&ctx, guild, msg.author.id).await {
                    self.say(&ctx, msg.channel_id, message).await;
                    return;
                }
                if let Ok(mut last) = discord.last_action.lock() {
                    *last = Some(format!("{} joined a room", shorten(&by, 40)));
                }
                let _ = self.app.emit(
                    "discord-room",
                    RoomCommand { action: "join", room_id: Some(room), requested_by: by.clone() },
                );
                self.say(&ctx, msg.channel_id, "🎧 Joining the room. I'll play whatever it plays, in sync with everyone listening in the browser. `leave room` to go back.").await;
            }
            Command::LeaveRoom => {
                let _ = self.app.emit(
                    "discord-room",
                    RoomCommand { action: "leave", room_id: None, requested_by: by.clone() },
                );
                self.react(&ctx, &msg, '👋').await;
            }
            Command::Clear => {
                self.request("clear", Vec::new(), &by);
                self.react(&ctx, &msg, '🗑').await;
            }
            Command::NextChapter | Command::PreviousChapter | Command::Chapter(_) => {
                match self.change_chapter(&command, &by) {
                    Ok(()) => {
                        let back = command == Command::PreviousChapter;
                        self.react(&ctx, &msg, if back { '⏪' } else { '⏩' }).await;
                    }
                    Err(message) => self.say(&ctx, msg.channel_id, message).await,
                }
            }
            Command::Chapters => {
                let text = match discord.showing() {
                    Some((snapshot, received)) if !snapshot.chapters.is_empty() => {
                        chapter_lines(&snapshot.chapters, snapshot.position_now(received))
                    }
                    _ => "This song has no chapters.".into(),
                };
                self.say(&ctx, msg.channel_id, text).await;
            }
            Command::Shuffle => {
                let on = discord.showing().is_some_and(|(s, _)| s.shuffle);
                self.request(if on { "shuffleOff" } else { "shuffleOn" }, Vec::new(), &by);
                self.react(&ctx, &msg, '🔀').await;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Commands for the page

fn parse_id(value: &str, what: &str) -> Result<u64, String> {
    value
        .trim()
        .parse::<u64>()
        .ok()
        .filter(|id| *id != 0)
        .ok_or_else(|| format!("That {what} ID is invalid."))
}

#[tauri::command]
pub async fn discord_status(app: AppHandle) -> DiscordStatus {
    let session = app.state::<Discord>().session().await;
    status_of(&app, session.as_ref())
}

/// Saves a new token (when given) and connects the bot.
#[tauri::command]
pub async fn discord_connect(app: AppHandle, token: Option<String>) -> Result<DiscordStatus, String> {
    if let Some(token) = token {
        let token = token.trim().trim_start_matches("Bot ").trim();
        if !looks_like_token(token) {
            return Err("That doesn't look like a bot token. In the Developer Portal open your app → Bot → Reset Token, then copy the whole token.".into());
        }
        crate::write_setting(&app, "discord_token", token)?;
    }
    if crate::read_setting(&app, "discord_token").unwrap_or_default().is_empty() {
        return Err("Paste your bot token first.".into());
    }
    crate::write_setting(&app, "discord_enabled", "true")?;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move { start(handle).await });
    Ok(discord_status(app).await)
}

#[tauri::command]
pub async fn discord_disconnect(app: AppHandle) -> Result<DiscordStatus, String> {
    crate::write_setting(&app, "discord_enabled", "false")?;
    stop_session(&app).await;
    Ok(discord_status(app).await)
}

#[tauri::command]
pub async fn discord_forget(app: AppHandle) -> Result<DiscordStatus, String> {
    stop_session(&app).await;
    crate::write_setting(&app, "discord_enabled", "false")?;
    crate::write_setting(&app, "discord_token", "")?;
    app.state::<Discord>().update_connection(|connection| {
        connection.bot_name = None;
        connection.bot_id = None;
        connection.app_id = None;
    });
    Ok(discord_status(app).await)
}

#[tauri::command]
pub async fn discord_join(
    app: AppHandle,
    server_id: String,
    channel_id: String,
) -> Result<DiscordStatus, String> {
    let guild = GuildId::new(parse_id(&server_id, "server")?);
    let channel = ChannelId::new(parse_id(&channel_id, "channel")?);
    join(&app, guild, channel).await?;
    Ok(discord_status(app).await)
}

#[tauri::command]
pub async fn discord_leave(app: AppHandle) -> Result<DiscordStatus, String> {
    leave(&app).await;
    Ok(discord_status(app).await)
}

#[tauri::command]
pub async fn discord_sync(app: AppHandle, snapshot: PlayerSnapshot) -> Result<(), String> {
    let discord = app.state::<Discord>();
    if let Ok(mut current) = discord.snapshot.lock() {
        *current = Some((snapshot, Instant::now()));
    }
    if discord.voice().is_some() {
        apply(&app).await;
    }
    tauri::async_runtime::spawn(async move { refresh_panel(&app).await });
    Ok(())
}

/// Shows (or hides) the panel's "Listen in browser" button for an open room.
#[tauri::command]
pub async fn discord_set_room(app: AppHandle, url: Option<String>) -> Result<(), String> {
    const WEB_APP: &str = "https://fancyducky.github.io/FeatherTune/";
    let url = url.filter(|url| url.starts_with(WEB_APP) && url.len() < 300);
    let discord = app.state::<Discord>();
    if let Ok(mut current) = discord.room_url.lock() {
        *current = url;
    }
    tauri::async_runtime::spawn(async move { refresh_panel(&app).await });
    Ok(())
}

#[tauri::command]
pub async fn discord_set_volume(app: AppHandle, volume: f32) -> Result<(), String> {
    let volume = if volume.is_finite() { volume.clamp(0.0, 1.0) } else { 0.5 };
    let discord = app.state::<Discord>();
    if let Ok(mut current) = discord.volume.lock() {
        *current = volume;
    }
    if let Some(playing) = &discord.mirror.lock().await.track {
        let _ = playing.handle.set_volume(volume);
    }
    crate::write_setting(&app, "discord_volume", &volume.to_string())
}

#[tauri::command]
pub async fn discord_open_invite(app: AppHandle) -> Result<(), String> {
    let status = discord_status(app).await;
    let url = status
        .invite_url
        .ok_or_else(|| "Save the bot token first.".to_string())?;
    open::that_detached(url).map_err(|error| format!("Could not open your browser: {error}"))
}

#[tauri::command]
pub fn discord_open_portal() -> Result<(), String> {
    open::that_detached("https://discord.com/developers/applications")
        .map_err(|error| format!("Could not open your browser: {error}"))
}

/// Opens a room link in the default browser. Only FeatherTune's web app.
#[tauri::command]
pub fn open_room_link(url: String) -> Result<(), String> {
    if !url.starts_with("https://fancyducky.github.io/FeatherTune/") {
        return Err("That isn't a FeatherTune room link.".into());
    }
    open::that_detached(url).map_err(|error| format!("Could not open your browser: {error}"))
}

/// Reconnects at launch when the bot was on last time.
pub fn resume_on_launch(app: &AppHandle) {
    // Lets a test copy run beside the installed app without two bots.
    if std::env::var_os("FEATHERTUNE_NO_DISCORD").is_some() {
        log::info!("Discord: not connecting, FEATHERTUNE_NO_DISCORD is set");
        return;
    }
    let enabled = crate::read_setting(app, "discord_enabled").as_deref() == Some("true");
    let token = crate::read_setting(app, "discord_token").unwrap_or_default();
    if enabled && !token.is_empty() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { start(app).await });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_need_the_word_play() {
        assert_eq!(
            parse_command("play https://youtu.be/dQw4w9WgXcQ"),
            Some(Command::PlayLink("https://youtu.be/dQw4w9WgXcQ".into()))
        );
        assert_eq!(
            parse_command("can you PLAY this <https://www.youtube.com/watch?v=dQw4w9WgXcQ> pls"),
            Some(Command::PlayLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ".into()))
        );
        assert_eq!(parse_command("look https://youtu.be/dQw4w9WgXcQ"), None);
        assert_eq!(parse_command("replay https://youtu.be/dQw4w9WgXcQ"), None);
        // Other links fall through to a search, which explains what works.
        assert_eq!(
            parse_command("play https://open.spotify.com/track/1"),
            Some(Command::PlaySearch("https://open.spotify.com/track/1".into()))
        );
    }

    #[test]
    fn reads_other_commands() {
        assert_eq!(
            parse_command("play Daft Punk One More Time"),
            Some(Command::PlaySearch("Daft Punk One More Time".into()))
        );
        assert_eq!(parse_command("!skip"), Some(Command::Skip));
        assert_eq!(parse_command("Pause"), Some(Command::Pause));
        assert_eq!(parse_command("play"), Some(Command::Resume));
        assert_eq!(parse_command("np"), Some(Command::NowPlaying));
        assert_eq!(parse_command("!help"), Some(Command::Help));
        assert_eq!(parse_command("help"), None);
        assert_eq!(parse_command("let's skip lunch"), None);
        assert_eq!(parse_command("play "), Some(Command::Resume));
    }

    #[test]
    fn tells_playlists_from_videos() {
        assert!(is_playlist_link("https://www.youtube.com/playlist?list=PL123"));
        assert!(!is_playlist_link("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123"));
        assert!(!is_playlist_link("https://youtu.be/dQw4w9WgXcQ?list=PL123"));
    }

    #[test]
    fn reads_the_app_id_from_a_token() {
        // "123456789012345678" in base64, as Discord puts it in a token. Built
        // from parts so secret scanners don't mistake this fake for a real one.
        let token = ["MTIzNDU2Nzg5MDEyMzQ1Njc4", "GabcDe", "abcdefghijklmnopqrstuvwxyz0123456789ABCD"].join(".");
        let token = token.as_str();
        assert_eq!(app_id_from_token(token), Some(123_456_789_012_345_678));
        assert!(looks_like_token(token));
        assert!(!looks_like_token("not a token"));
        assert!(invite_url(1).contains("permissions=3230784"));
    }

    #[test]
    fn reads_queue_edits() {
        assert_eq!(parse_command("remove 3"), Some(Command::Remove(3)));
        assert_eq!(parse_command("!rm #2"), Some(Command::Remove(2)));
        assert_eq!(parse_command("move 5 1"), Some(Command::Move(5, 1)));
        assert_eq!(parse_command("move 5 to 1"), Some(Command::Move(5, 1)));
        assert_eq!(parse_command("remove 0"), None);
        assert_eq!(parse_command("clear"), Some(Command::Clear));
        assert_eq!(
            parse_command("join https://fancyducky.github.io/FeatherTune/#room=Ku0DMt8cgNPWq12uBPYnPg"),
            Some(Command::JoinRoom(Some("Ku0DMt8cgNPWq12uBPYnPg".into())))
        );
        assert_eq!(
            parse_command("!Join Ku0DMt8cgNPWq12uBPYnPg"),
            Some(Command::JoinRoom(Some("Ku0DMt8cgNPWq12uBPYnPg".into())))
        );
        assert_eq!(parse_command("join my channel please"), Some(Command::JoinRoom(None)));
        assert_eq!(parse_command("join"), None);
        assert_eq!(parse_command("leave room"), Some(Command::LeaveRoom));
        assert_eq!(parse_command("leave"), Some(Command::Leave));
        assert_eq!(parse_command("shuffle"), Some(Command::Shuffle));
        // Song names with numbers still search.
        assert_eq!(
            parse_command("play 22 taylor swift"),
            Some(Command::PlaySearch("22 taylor swift".into()))
        );
    }

    #[test]
    fn reads_and_follows_chapter_commands() {
        assert_eq!(parse_command("next chapter"), Some(Command::NextChapter));
        assert_eq!(parse_command("!Previous Chapter"), Some(Command::PreviousChapter));
        assert_eq!(parse_command("chapter 12"), Some(Command::Chapter(12)));
        assert_eq!(parse_command("chapter #3"), Some(Command::Chapter(3)));
        assert_eq!(parse_command("chapters"), Some(Command::Chapters));
        assert_eq!(parse_command("chapter 3 was great"), None);

        let chapters: Vec<Chapter> = (0..100)
            .map(|n| Chapter { title: format!("{}{n}", "*long_title".repeat(8)), start: f64::from(n) * 100.0 })
            .collect();
        let target = |position, command| chapter_target(&chapters, position, &command);
        assert_eq!(target(150.0, Command::NextChapter), Ok(2));
        assert_eq!(target(150.0, Command::PreviousChapter), Ok(1));
        assert_eq!(target(101.0, Command::PreviousChapter), Ok(0));
        assert_eq!(target(1.0, Command::PreviousChapter), Ok(0));
        assert_eq!(target(0.0, Command::Chapter(100)), Ok(99));
        assert!(target(0.0, Command::Chapter(0)).is_err());
        assert!(target(0.0, Command::Chapter(101)).is_err());
        assert!(target(9950.0, Command::NextChapter).is_err());
        assert!(chapter_target(&[], 0.0, &Command::NextChapter).is_err());

        let list = chapter_lines(&chapters, 5050.0);
        assert!(list.contains("\n51. `1:23:20` **"));
        assert!(list.chars().count() < 2000, "{}", list.chars().count());
    }

    #[test]
    fn leaves_failed_songs_alone_for_a_while() {
        let discord = Discord::default();
        assert!(!discord.is_blocked("a"));
        assert!(discord.block("a", "Sign in to confirm you're not a bot"));
        assert!(discord.is_blocked("a"));
        assert!(!discord.is_blocked("b"));
        assert!(!discord.block("a", "Sign in to confirm you're not a bot"));
        assert!(discord.block("b", "unavailable"));
        discord.unblock();
        assert!(!discord.is_blocked("b"));

        assert_eq!(retry_delay("Too many requests", 1), Duration::from_secs(15));
        assert_eq!(retry_delay("Too many requests", 3), Duration::from_secs(60));
        assert_eq!(retry_delay("Too many requests", 99), Duration::from_secs(600));
        // The message shown for unavailable videos still counts as one.
        assert_eq!(retry_delay("If it's unavailable there too", 1), Duration::from_secs(600));
    }

    #[test]
    fn shortens_long_titles() {
        assert_eq!(shorten("abcdef", 4), "abc…");
        assert_eq!(shorten("abc", 4), "abc");
    }

    #[test]
    fn escapes_titles_and_formats_times() {
        assert_eq!(escape_markdown("a*b_c"), "a\\*b\\_c");
        assert_eq!(clock(83.4), "1:23");
        assert_eq!(clock(3723.0), "1:02:03");
    }
}
