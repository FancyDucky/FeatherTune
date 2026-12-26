// FeatherTune Rooms: runs on YouTube pages. Only the tab you share reports
// what it plays (see ../messages.ts for the messages).
;(() => {
  let shared = false
  let lastRealPosition = 0
  let timer = 0

  const video = () =>
    document.querySelector('#movie_player video.html5-main-video') ||
    document.querySelector('video.html5-main-video') ||
    document.querySelector('video')

  const adShowing = () => Boolean(document.querySelector('#movie_player.ad-showing, .ad-showing'))

  const videoId = () => {
    const url = new URL(location.href)
    const id =
      url.searchParams.get('v') || (/^\/(?:shorts|live)\/([\w-]{11})/.exec(url.pathname) || [])[1]
    return id && /^[\w-]{11}$/.test(id) ? id : null
  }

  const text = (selector) => document.querySelector(selector)?.textContent?.trim() || ''

  const describe = (id, media) => {
    // The media session matches what's playing on both YouTube and YouTube Music.
    const meta = navigator.mediaSession?.metadata
    const title =
      meta?.title ||
      text('ytd-watch-metadata h1') ||
      text('ytmusic-player-bar .title') ||
      document.title.replace(/ - YouTube( Music)?$/, '')
    const artist =
      meta?.artist ||
      text('ytd-watch-metadata #owner #channel-name a') ||
      text('ytmusic-player-bar .byline a')
    return {
      id,
      title: title.slice(0, 300) || 'YouTube video',
      artist: artist.slice(0, 300),
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      duration: media && Number.isFinite(media.duration) && !adShowing() ? media.duration : null,
      playable: true,
    }
  }

  const send = (message) => {
    try {
      chrome.runtime.sendMessage(message).catch(() => undefined)
    } catch {
      // The extension was reloaded; this old copy of the script is finished.
      shared = false
      clearInterval(timer)
    }
  }

  const report = () => {
    if (!shared) return
    const media = video()
    const id = videoId()
    const ad = adShowing()
    // During an ad the video element plays the ad; keep the song's place.
    if (media && !ad) lastRealPosition = media.currentTime
    send({
      type: 'tab-state',
      song: id ? describe(id, media) : null,
      playing: Boolean(media && id && !media.paused && !ad),
      position: lastRealPosition,
    })
  }

  for (const event of ['play', 'pause', 'seeked', 'loadeddata', 'durationchange', 'ratechange']) {
    document.addEventListener(event, report, true)
  }
  document.addEventListener(
    'ended',
    () => {
      if (shared && !adShowing()) send({ type: 'tab-ended' })
    },
    true,
  )
  // YouTube changes videos without loading a new page.
  document.addEventListener('yt-navigate-finish', report)

  const click = (selector) => {
    const button = document.querySelector(selector)
    if (button) button.click()
    return Boolean(button)
  }

  const run = (message) => {
    const media = video()
    switch (message.command) {
      case 'play':
        media?.play().catch(() => undefined)
        break
      case 'pause':
        media?.pause()
        break
      case 'restart':
        if (media) media.currentTime = 0
        media?.play().catch(() => undefined)
        break
      case 'next':
        if (!click('.ytp-next-button') && !click('ytmusic-player-bar .next-button') && media) {
          media.currentTime = media.duration
        }
        break
      case 'previous':
        // YouTube only has a previous button in playlists; otherwise start over.
        if (media && media.currentTime > 5) media.currentTime = 0
        else if (
          !click('.ytp-prev-button[aria-disabled="false"]') &&
          !click('ytmusic-player-bar .previous-button') &&
          media
        ) {
          media.currentTime = 0
        }
        break
      case 'load':
        if (/^[\w-]{11}$/.test(message.videoId) && message.videoId !== videoId()) {
          location.assign(`/watch?v=${message.videoId}`)
        }
        break
    }
    setTimeout(report, 300)
  }

  const setShared = (value) => {
    shared = value
    clearInterval(timer)
    if (shared) {
      timer = setInterval(report, 1000)
      report()
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'shared') setShared(Boolean(message.shared))
    if (message?.type === 'command' && shared) run(message)
  })

  // After a reload (or opening a new video by link), ask whether this tab is shared.
  chrome.runtime
    .sendMessage({ type: 'am-i-shared' })
    .then((answer) => setShared(Boolean(answer?.shared)))
    .catch(() => undefined)
})()
