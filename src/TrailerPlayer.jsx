import { useCallback, useEffect, useRef, useState } from 'react'
import { getMovieTrailerSources } from './services/trailers.js'

const VIDEO_READY_TIMEOUT_MS = 12000
const YOUTUBE_PLAYER_TIMEOUT_MS = 20000

let youtubeIframeApiPromise = null

const loadYouTubeIframeApi = () => {
  if (window.YT?.Player) return Promise.resolve(window.YT)
  if (youtubeIframeApiPromise) return youtubeIframeApiPromise

  youtubeIframeApiPromise = new Promise((resolve, reject) => {
    let settled = false
    let timeout
    const previousCallback = window.onYouTubeIframeAPIReady
    const script = document.createElement('script')
    const finish = (error) => {
      if (settled) return
      settled = true
      window.clearTimeout(timeout)
      window.onYouTubeIframeAPIReady = previousCallback
      if (error) {
        script.remove()
        reject(error)
        return
      }
      if (typeof previousCallback === 'function') previousCallback()
      if (window.YT?.Player) resolve(window.YT)
      else reject(new Error('YouTube player API did not initialize.'))
    }

    window.onYouTubeIframeAPIReady = () => finish()
    timeout = window.setTimeout(() => finish(new Error('YouTube player API timed out.')), YOUTUBE_PLAYER_TIMEOUT_MS)
    script.src = 'https://www.youtube.com/iframe_api'
    script.async = true
    script.addEventListener('error', () => finish(new Error('YouTube player API failed to load.')), { once: true })
    document.head.append(script)
  }).catch((error) => {
    youtubeIframeApiPromise = null
    throw error
  })

  return youtubeIframeApiPromise
}

function PlayerStatus({ state, message }) {
  if (state === 'playing') return null
  if (state === 'error') {
    return <p className="trailer-unavailable" role="alert">Trailer hiện chưa khả dụng.</p>
  }

  return (
    <div className={`trailer-player-status${state === 'loading' ? ' is-loading' : ''}`} role="status" aria-live="polite">
      {state === 'loading' && <span className="trailer-player-spinner" aria-hidden="true" />}
      <span>{message}</span>
    </div>
  )
}

function YouTubeTrailer({ videoId }) {
  const playerContainerRef = useRef(null)
  const playerRef = useRef(null)
  const timeoutRef = useRef(null)
  const [state, setState] = useState('loading')
  const [message, setMessage] = useState('Đang tải trailer…')

  useEffect(() => {
    let active = true
    let failed = false
    let hasPlayed = false
    let player = null
    let playerHost = null
    const playerContainer = playerContainerRef.current

    const clearPlaybackTimeout = () => {
      window.clearTimeout(timeoutRef.current)
      timeoutRef.current = null
    }
    const startPlaybackTimeout = () => {
      clearPlaybackTimeout()
      timeoutRef.current = window.setTimeout(() => fail(), YOUTUBE_PLAYER_TIMEOUT_MS)
    }
    const fail = () => {
      if (!active || failed) return
      failed = true
      clearPlaybackTimeout()
      playerRef.current?.destroy()
      playerRef.current = null
      player = null
      playerHost?.remove()
      setState('error')
    }

    loadYouTubeIframeApi()
      .then((youtube) => {
        if (!active || !playerContainer) return
        playerHost = document.createElement('div')
        playerHost.className = 'trailer-player-host'
        const iframe = document.createElement('iframe')
        iframe.title = `YouTube trailer ${videoId}`
        iframe.src = `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&enablejsapi=1&playsinline=1&origin=${encodeURIComponent(window.location.origin)}`
        iframe.referrerPolicy = 'strict-origin-when-cross-origin'
        iframe.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen')
        iframe.addEventListener('error', fail, { once: true })
        playerHost.appendChild(iframe)
        playerContainer.appendChild(playerHost)
        player = new youtube.Player(iframe, {
          events: {
            onReady: (event) => {
              if (!active || failed) return
              const iframe = event.target.getIframe()
              let iframeOrigin
              try {
                iframeOrigin = new URL(iframe.src).origin
              } catch {
                fail()
                return
              }
              if (iframeOrigin !== 'https://www.youtube-nocookie.com') {
                fail()
                return
              }
              iframe.title = `YouTube trailer ${videoId}`
              iframe.referrerPolicy = 'strict-origin-when-cross-origin'
              iframe.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen')
              iframe.addEventListener('error', fail, { once: true })
              setState('ready')
              setMessage('Trình phát sẵn sàng — nhấn phát nếu video chưa tự chạy.')
              startPlaybackTimeout()
              event.target.playVideo()
            },
            onStateChange: (event) => {
              if (!active || failed) return
              if (event.data === youtube.PlayerState.PLAYING) {
                hasPlayed = true
                clearPlaybackTimeout()
                setState('playing')
              } else if (event.data === youtube.PlayerState.BUFFERING) {
                setState('loading')
                setMessage('Đang tải video…')
                startPlaybackTimeout()
              } else if (event.data === youtube.PlayerState.PAUSED) {
                setState('ready')
                setMessage('Video đang tạm dừng.')
                if (hasPlayed) clearPlaybackTimeout()
              } else if (event.data === youtube.PlayerState.ENDED) {
                clearPlaybackTimeout()
                setState('ready')
                setMessage('Trailer đã kết thúc.')
              } else if (event.data === youtube.PlayerState.CUED) {
                setState('ready')
                setMessage('Trình phát sẵn sàng — nhấn phát nếu video chưa tự chạy.')
              }
            },
            onAutoplayBlocked: () => {
              if (!active || failed) return
              clearPlaybackTimeout()
              setState('ready')
              setMessage('Tự động phát bị chặn — nhấn nút phát để xem trailer.')
            },
            onError: fail,
          },
        })
        playerRef.current = player
      })
      .catch(fail)

    return () => {
      active = false
      clearPlaybackTimeout()
      player?.destroy()
      playerHost?.remove()
      playerRef.current = null
    }
  }, [videoId])

  return (
    <div ref={playerContainerRef} className="trailer-player-frame">
      <PlayerStatus state={state} message={message} />
    </div>
  )
}

export default function TrailerPlayer({ movie }) {
  const { videoUrl, videoMimeType, youtubeVideoId } = getMovieTrailerSources(movie)
  const hasVideoSource = Boolean(videoUrl && videoMimeType)
  const initialSource = hasVideoSource ? 'checking' : youtubeVideoId ? 'youtube' : 'unavailable'
  const [source, setSource] = useState(initialSource)
  const [state, setState] = useState(initialSource === 'unavailable' ? 'error' : 'loading')
  const [message, setMessage] = useState('Đang kiểm tra nguồn trailer…')
  const videoReadyRef = useRef(false)

  const switchToFallback = useCallback(() => {
    setSource(youtubeVideoId ? 'youtube' : 'unavailable')
    setState(youtubeVideoId ? 'loading' : 'error')
  }, [youtubeVideoId])

  useEffect(() => {
    if (!videoUrl || !videoMimeType) return undefined

    let active = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), VIDEO_READY_TIMEOUT_MS)

    fetch(videoUrl, { method: 'HEAD', signal: controller.signal, cache: 'no-store' })
      .then((response) => {
        if (!active) return
        const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
        if (!response.ok || contentType !== videoMimeType) {
          switchToFallback()
          return
        }
        videoReadyRef.current = false
        setSource('video')
        setState('loading')
        setMessage('Đang tải video…')
      })
      .catch(() => {
        if (active) switchToFallback()
      })
      .finally(() => window.clearTimeout(timeout))

    return () => {
      active = false
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [videoMimeType, videoUrl, youtubeVideoId, switchToFallback])

  useEffect(() => {
    if (source !== 'video') return undefined
    const timeout = window.setTimeout(() => {
      if (!videoReadyRef.current) switchToFallback()
    }, VIDEO_READY_TIMEOUT_MS)
    return () => window.clearTimeout(timeout)
  }, [source, switchToFallback])

  const markVideoReady = (event) => {
    const duration = event.currentTarget.duration
    if (!Number.isFinite(duration) || duration <= 0) {
      switchToFallback()
      return
    }
    videoReadyRef.current = true
    setState('ready')
    setMessage('Video đã tải — nhấn phát nếu chưa tự chạy.')
  }

  if (source === 'youtube' && youtubeVideoId) return <YouTubeTrailer videoId={youtubeVideoId} />
  if (source === 'unavailable') {
    return <p className="trailer-unavailable" role="alert">Trailer hiện chưa khả dụng.</p>
  }
  if (source !== 'video') {
    return <PlayerStatus state="loading" message={message} />
  }

  return (
    <div className="trailer-player-frame">
      <video
        autoPlay
        controls
        preload="metadata"
        onLoadedMetadata={markVideoReady}
        onCanPlay={markVideoReady}
        onPlaying={() => {
          videoReadyRef.current = true
          setState('playing')
        }}
        onError={switchToFallback}
      >
        <source src={videoUrl} type={videoMimeType} />
        Trình duyệt không hỗ trợ phát video.
      </video>
      <PlayerStatus state={state} message={message} />
    </div>
  )
}
