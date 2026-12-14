const getYouTubeVideoId = (url) => {
  if (typeof url !== 'string') return null

  let parsedUrl
  try {
    parsedUrl = new URL(url)
  } catch {
    return null
  }

  if (parsedUrl.protocol !== 'https:') return null

  const host = parsedUrl.hostname.toLowerCase()
  let videoId = null
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(host)) {
    if (parsedUrl.pathname === '/watch') {
      videoId = parsedUrl.searchParams.get('v')
    } else {
      const match = parsedUrl.pathname.match(/^\/embed\/([A-Za-z0-9_-]{11})\/?$/)
      videoId = match ? match[1] : null
    }
  } else if (host === 'youtu.be' || host === 'www.youtu.be') {
    const match = parsedUrl.pathname.match(/^\/([A-Za-z0-9_-]{11})\/?$/)
    videoId = match ? match[1] : null
  }

  return typeof videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(videoId)
    ? videoId
    : null
}

const getMovieYouTubeVideoId = (movie) => {
  const trailerLinks = typeof movie?.trailerLinks === 'string'
    ? [movie.trailerLinks]
    : Array.isArray(movie?.trailerLinks) ? movie.trailerLinks : []
  const sourceUrls = Array.isArray(movie?.sourceUrls) ? movie.sourceUrls : []
  return [movie?.trailerUrl, ...trailerLinks, ...sourceUrls]
    .map(getYouTubeVideoId)
    .find(Boolean) ?? null
}

const isDirectVideoUrl = (url) => typeof url === 'string' && /\.(mp4|webm|ogg)(?:[?#].*)?$/i.test(url)

const getVideoMimeType = (url) => {
  const extension = url.match(/\.(mp4|webm|ogg)(?:[?#].*)?$/i)?.[1]?.toLowerCase()
  if (extension === 'mp4') return 'video/mp4'
  if (extension === 'webm') return 'video/webm'
  if (extension === 'ogg') return 'video/ogg'
  return null
}

export const getMovieTrailerSources = (movie) => {
  let videoUrl = null
  const trailerLinks = typeof movie?.trailerLinks === 'string'
    ? [movie.trailerLinks]
    : Array.isArray(movie?.trailerLinks) ? movie.trailerLinks : []
  const videoLink = [movie?.trailerUrl, ...trailerLinks].find(isDirectVideoUrl)
  if (videoLink) {
    try {
      const parsedUrl = new URL(videoLink, window.location.origin)
      if (parsedUrl.protocol === 'https:' || parsedUrl.origin === window.location.origin) {
        videoUrl = parsedUrl.href
      }
    } catch {
      videoUrl = null
    }
  }

  return {
    videoUrl,
    videoMimeType: videoUrl ? getVideoMimeType(videoUrl) : null,
    youtubeVideoId: getMovieYouTubeVideoId(movie),
  }
}
