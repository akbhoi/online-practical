// Live updates: one WebSocket to the console API that says when part of the
// page is out of date, e.g. {"topics":["worksheet"]}. Hints carry no data;
// the page reloads that part through the normal API. If the socket cannot
// connect (a school proxy that blocks WebSockets, the Worker without its
// Durable Object), pages keep polling, just more often.

const PING_MS = 30000;
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 60000;
// The hub closes with this code when the session has expired.
const CLOSE_SESSION_ENDED = 4401;

export function liveUrl(base, role) {
  const url = new URL('/api/live', base);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.searchParams.set('role', role);
  return url.toString();
}

export function parseHint(text) {
  try {
    const message = JSON.parse(text);
    if (!Array.isArray(message?.topics)) return [];
    return message.topics.filter((t) => typeof t === 'string');
  } catch {
    return [];
  }
}

// Delay before reconnect attempt number `attempt` (0 = first): doubles up to
// a minute, with jitter so a whole class does not reconnect at once.
export function retryDelay(attempt, random = Math.random) {
  const base = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** attempt);
  return Math.round(base / 2 + random() * (base / 2));
}

// base: the console API's origin (API_BASE in api.js).
// role: 'student' or 'teacher'.
// onHint(topic): something the page shows changed.
// onReconnect(): the socket came back after a gap; hints may have been
//   missed, so reload everything.
// onStateChange(connected): pages poll more often while disconnected.
// onSessionEnded(): the session expired; the page should go to its login.
export function connectLive({ base, role, onHint, onReconnect, onStateChange, onSessionEnded }) {
  let socket = null;
  let pingTimer = null;
  let retryTimer = null;
  let attempt = 0;
  let everConnected = false;
  let stopped = false;
  let connected = false;

  function setConnected(next) {
    if (next === connected) return;
    connected = next;
    onStateChange?.(connected);
  }

  function scheduleRetry() {
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(open, retryDelay(attempt));
    attempt += 1;
  }

  function open() {
    if (stopped) return;
    try {
      socket = new WebSocket(liveUrl(base, role));
    } catch (error) {
      console.error('Could not open the live-update socket', error);
      scheduleRetry();
      return;
    }
    const current = socket;
    current.addEventListener('open', () => {
      if (current !== socket) return;
      attempt = 0;
      setConnected(true);
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (current.readyState === WebSocket.OPEN) current.send('ping');
      }, PING_MS);
      if (everConnected) onReconnect?.();
      everConnected = true;
    });
    current.addEventListener('message', (event) => {
      if (current !== socket || typeof event.data !== 'string' || event.data === 'pong') return;
      for (const topic of parseHint(event.data)) onHint(topic);
    });
    current.addEventListener('close', (event) => {
      if (current !== socket) return;
      clearInterval(pingTimer);
      pingTimer = null;
      socket = null;
      setConnected(false);
      if (event.code === CLOSE_SESSION_ENDED) {
        stopped = true;
        onSessionEnded?.();
        return;
      }
      scheduleRetry();
    });
    // An 'error' is always followed by 'close', which handles the retry.
  }

  // Back online, or the tab is visible again: retry now instead of waiting
  // out the backoff.
  function retrySoon() {
    if (stopped || socket) return;
    attempt = 0;
    clearTimeout(retryTimer);
    open();
  }
  function onVisibility() {
    if (document.visibilityState === 'visible') retrySoon();
  }
  window.addEventListener('online', retrySoon);
  document.addEventListener('visibilitychange', onVisibility);

  open();

  return {
    connected: () => connected,
    close() {
      stopped = true;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      window.removeEventListener('online', retrySoon);
      document.removeEventListener('visibilitychange', onVisibility);
      const current = socket;
      socket = null;
      setConnected(false);
      current?.close(1000, 'Page closed the connection');
    },
  };
}

// Runs fn at most once per `ms`. Calls during the wait collapse into one call
// at its end, so 40 students submitting together cause one reload.
export function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  return () => {
    if (timer) return;
    const wait = Math.max(0, last + ms - Date.now());
    timer = setTimeout(() => {
      timer = null;
      last = Date.now();
      fn();
    }, wait);
  };
}
