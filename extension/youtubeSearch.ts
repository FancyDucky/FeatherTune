import { cleanRoomSong, lookUpYouTube, youTubeIdsIn, type RoomSong } from '../src/room/protocol'

const RESULTS = 12

/** "1:02:03" → 3723 seconds. */
function seconds(text: unknown) {
  if (typeof text !== 'string' || !/^\d+(:\d{1,2}){1,2}$/.test(text)) return null
  return text.split(':').reduce((total, part) => total * 60 + Number(part), 0)
}

function videoRenderers(data: unknown, found: Record<string, any>[] = []) {
  if (found.length >= RESULTS * 2 || !data || typeof data !== 'object') return found
  if (Array.isArray(data)) {
    for (const item of data) videoRenderers(item, found)
    return found
  }
  const record = data as Record<string, unknown>
  if (record.videoRenderer && typeof record.videoRenderer === 'object') {
    found.push(record.videoRenderer as Record<string, any>)
    return found
  }
  for (const value of Object.values(record)) videoRenderers(value, found)
  return found
}

/**
 * Searches YouTube for guests. The extension may read youtube.com, so it can
 * read the same results page you'd see; pasted links work too.
 */
export async function searchYouTube(query: string): Promise<RoomSong[]> {
  const links = youTubeIdsIn(query)
  if (links.length) return Promise.all(links.slice(0, 10).map(lookUpYouTube))

  // sp=EgIQAQ%3D%3D limits results to videos.
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%253D%253D`
  const html = await (await fetch(url, { credentials: 'omit' })).text()
  const match = /var ytInitialData = (\{.*?\});<\/script>/s.exec(html)
  if (!match) return []
  const songs: RoomSong[] = []
  for (const video of videoRenderers(JSON.parse(match[1]))) {
    // Live streams and upcoming premieres have no length; skip premieres.
    if (video.upcomingEventData) continue
    const song = cleanRoomSong({
      id: video.videoId,
      title: video.title?.runs?.[0]?.text ?? video.title?.simpleText,
      artist: video.ownerText?.runs?.[0]?.text ?? video.longBylineText?.runs?.[0]?.text,
      thumbnail: `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`,
      duration: seconds(video.lengthText?.simpleText),
    })
    if (song && !songs.some((item) => item.id === song.id)) songs.push(song)
    if (songs.length >= RESULTS) break
  }
  return songs
}
