use std::net::TcpListener;
use std::time::Duration;

use base64::Engine;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tiny_http::{Header, Response, Server};
use url::Url;

const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const API_ROOT: &str = "https://www.googleapis.com/youtube/v3";
const YOUTUBE_SCOPE: &str = "https://www.googleapis.com/auth/youtube";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OAuthTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: i64,
    refresh_token: Option<String>,
}

pub async fn authorize(
    client_id: &str,
    client_secret: &str,
) -> Result<(OAuthTokens, Option<String>), String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|error| format!("Could not start the Google sign-in callback: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let server = Server::from_listener(listener, None).map_err(|error| error.to_string())?;
    let redirect_uri = format!("http://127.0.0.1:{port}/oauth/callback");
    let state = random_urlsafe(24);
    let verifier = random_urlsafe(48);
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(Sha256::digest(verifier.as_bytes()));

    let mut auth_url = Url::parse("https://accounts.google.com/o/oauth2/v2/auth")
        .map_err(|error| error.to_string())?;
    auth_url
        .query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", YOUTUBE_SCOPE)
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent")
        .append_pair("state", &state)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256");
    open::that(auth_url.as_str())
        .map_err(|error| format!("Could not open Google sign-in: {error}"))?;

    let expected_state = state.clone();
    let code = tauri::async_runtime::spawn_blocking(move || {
        receive_authorization_code(server, &expected_state)
    })
    .await
    .map_err(|error| error.to_string())??;

    let response = Client::new()
        .post(TOKEN_URL)
        .form(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("code", code.as_str()),
            ("code_verifier", verifier.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("grant_type", "authorization_code"),
        ])
        .send()
        .await
        .map_err(|error| format!("Google token exchange failed: {error}"))?;
    let status = response.status();
    let body = response.text().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(format!("Google sign-in failed: {body}"));
    }
    let token: TokenResponse =
        serde_json::from_str(&body).map_err(|error| format!("Invalid Google response: {error}"))?;
    let refresh_token = token.refresh_token.ok_or_else(|| {
        "Google did not return a refresh token. Revoke FeatherTune access and connect again."
            .to_string()
    })?;
    let tokens = OAuthTokens {
        access_token: token.access_token,
        refresh_token,
        expires_at: Utc::now() + ChronoDuration::seconds(token.expires_in.saturating_sub(60)),
    };
    let account_name = channel_name(&tokens.access_token).await.ok().flatten();
    Ok((tokens, account_name))
}

pub async fn refresh(
    client_id: &str,
    client_secret: &str,
    refresh_token: &str,
) -> Result<OAuthTokens, String> {
    let response = Client::new()
        .post(TOKEN_URL)
        .form(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("refresh_token", refresh_token),
            ("grant_type", "refresh_token"),
        ])
        .send()
        .await
        .map_err(|error| format!("Could not refresh Google sign-in: {error}"))?;
    let status = response.status();
    let body = response.text().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(format!("Google sign-in expired: {body}"));
    }
    let token: TokenResponse =
        serde_json::from_str(&body).map_err(|error| format!("Invalid Google response: {error}"))?;
    Ok(OAuthTokens {
        access_token: token.access_token,
        refresh_token: refresh_token.to_string(),
        expires_at: Utc::now() + ChronoDuration::seconds(token.expires_in.saturating_sub(60)),
    })
}

pub async fn create_playlist(
    access_token: &str,
    name: &str,
    privacy: &str,
) -> Result<String, String> {
    let body = json!({
        "snippet": {
            "title": name,
            "description": "Created with FeatherTune"
        },
        "status": {
            "privacyStatus": privacy
        }
    });
    let value = youtube_request(
        Client::new()
            .post(format!("{API_ROOT}/playlists?part=snippet,status"))
            .bearer_auth(access_token)
            .json(&body),
    )
    .await?;
    value
        .get("id")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .ok_or_else(|| "YouTube did not return the new playlist ID.".into())
}

pub async fn add_video(
    access_token: &str,
    playlist_id: &str,
    video_id: &str,
) -> Result<String, String> {
    let body = json!({
        "snippet": {
            "playlistId": playlist_id,
            "resourceId": {
                "kind": "youtube#video",
                "videoId": video_id
            }
        }
    });
    let value = youtube_request(
        Client::new()
            .post(format!("{API_ROOT}/playlistItems?part=snippet"))
            .bearer_auth(access_token)
            .json(&body),
    )
    .await?;
    value
        .get("id")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
        .ok_or_else(|| "YouTube did not return the playlist-item ID.".into())
}

/// Moves a playlist item to a zero-based position on YouTube.
pub async fn move_playlist_item(
    access_token: &str,
    item_id: &str,
    playlist_id: &str,
    video_id: &str,
    position: usize,
) -> Result<(), String> {
    let body = json!({
        "id": item_id,
        "snippet": {
            "playlistId": playlist_id,
            "position": position,
            "resourceId": {
                "kind": "youtube#video",
                "videoId": video_id
            }
        }
    });
    youtube_request(
        Client::new()
            .put(format!("{API_ROOT}/playlistItems?part=snippet"))
            .bearer_auth(access_token)
            .json(&body),
    )
    .await
    .map(|_| ())
}

pub async fn delete_playlist(access_token: &str, playlist_id: &str) -> Result<(), String> {
    youtube_empty_request(
        Client::new()
            .delete(format!("{API_ROOT}/playlists"))
            .bearer_auth(access_token)
            .query(&[("id", playlist_id)]),
    )
    .await
}

pub async fn find_playlist_item(
    access_token: &str,
    playlist_id: &str,
    video_id: &str,
) -> Result<Option<String>, String> {
    let value = youtube_request(
        Client::new()
            .get(format!("{API_ROOT}/playlistItems"))
            .bearer_auth(access_token)
            .query(&[
                ("part", "id"),
                ("playlistId", playlist_id),
                ("videoId", video_id),
                ("maxResults", "50"),
            ]),
    )
    .await?;
    Ok(value
        .get("items")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(|item| item.get("id"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned))
}

pub async fn delete_playlist_item(
    access_token: &str,
    playlist_item_id: &str,
) -> Result<(), String> {
    youtube_empty_request(
        Client::new()
            .delete(format!("{API_ROOT}/playlistItems"))
            .bearer_auth(access_token)
            .query(&[("id", playlist_item_id)]),
    )
    .await
}

async fn channel_name(access_token: &str) -> Result<Option<String>, String> {
    let value = youtube_request(
        Client::new()
            .get(format!("{API_ROOT}/channels?part=snippet&mine=true"))
            .bearer_auth(access_token),
    )
    .await?;
    Ok(value
        .get("items")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(|item| item.get("snippet"))
        .and_then(|snippet| snippet.get("title"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned))
}

async fn youtube_request(builder: reqwest::RequestBuilder) -> Result<Value, String> {
    let response = builder
        .send()
        .await
        .map_err(|error| format!("YouTube API request failed: {error}"))?;
    let status = response.status();
    let body = response.text().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(format!("YouTube API rejected the request: {body}"));
    }
    serde_json::from_str(&body).map_err(|error| error.to_string())
}

async fn youtube_empty_request(builder: reqwest::RequestBuilder) -> Result<(), String> {
    let response = builder
        .send()
        .await
        .map_err(|error| format!("YouTube API request failed: {error}"))?;
    let status = response.status();
    let body = response.text().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(format!("YouTube API rejected the request: {body}"));
    }
    Ok(())
}

fn receive_authorization_code(server: Server, expected_state: &str) -> Result<String, String> {
    let request = server
        .recv_timeout(Duration::from_secs(180))
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "Google sign-in timed out.".to_string())?;
    let callback = Url::parse(&format!("http://localhost{}", request.url()))
        .map_err(|error| error.to_string())?;
    let values = callback
        .query_pairs()
        .into_owned()
        .collect::<std::collections::HashMap<_, _>>();
    let response_text = if values.get("code").is_some() {
        "FeatherTune is connected. You can close this browser tab."
    } else {
        "FeatherTune could not connect. You can close this browser tab."
    };
    let content_type = Header::from_bytes("Content-Type", "text/html; charset=utf-8")
        .map_err(|_| "Could not create the OAuth response.".to_string())?;
    request
        .respond(
            Response::from_string(format!(
                "<html><body style=\"font-family:system-ui;background:#111;color:#eee;padding:40px\"><h2>{response_text}</h2></body></html>"
            ))
            .with_header(content_type),
        )
        .map_err(|error| error.to_string())?;
    if values.get("state").map(String::as_str) != Some(expected_state) {
        return Err("Google sign-in state did not match.".into());
    }
    if let Some(error) = values.get("error") {
        return Err(format!("Google sign-in was cancelled: {error}"));
    }
    values
        .get("code")
        .cloned()
        .ok_or_else(|| "Google did not return an authorization code.".into())
}

fn random_urlsafe(bytes: usize) -> String {
    let values = (0..bytes).map(|_| rand::random::<u8>()).collect::<Vec<_>>();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(values)
}
