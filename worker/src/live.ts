// Live updates. Every open student and teacher page holds one WebSocket to a
// single Durable Object, LiveHub. When something changes (the teacher starts
// a practical, a student submits an answer), the Worker tells the hub, and
// the hub sends the pages that care a short hint such as
// {"topics":["worksheet"]}. A hint carries no data: the page reloads that
// part through the normal API, which still checks every permission. Pages
// keep a slow poll as a safety net, so a lost hint only delays an update.
//
// The hub uses the WebSocket Hibernation API, so idle sockets cost nothing
// while they wait, and it lives at Cloudflare's edge, so it keeps working
// while the lab VM is switched off.

import { DurableObject } from 'cloudflare:workers';

/** Who a socket belongs to. Set by the Worker after it checked the cookie. */
export type LiveIdentity = { role: 'teacher'; exp: number } | { role: 'student'; studentId: string; exp: number };

/** Hints for one audience. */
export interface Hint {
  to: 'teacher' | 'students' | 'everyone' | { student: string };
  topics: string[];
}

export interface LiveEnv {
  LIVE?: DurableObjectNamespace<LiveHub>;
}

// One hub serves the whole console: a school has a few hundred students at
// most, far below what one Durable Object can hold.
const HUB_NAME = 'lab';
// Refuse new sockets beyond this, so a bug or abuse cannot pile them up.
const MAX_SOCKETS = 2000;
// Close code a page reads as "log in again"; it does not reconnect.
export const CLOSE_SESSION_ENDED = 4401;
const TOPIC = /^[a-z][a-z-]{0,31}$/;
const STUDENT_ID = /^[A-Za-z0-9_.-]{1,64}$/;

function tagFor(to: Hint['to']): string {
  if (typeof to === 'object') return `student:${to.student}`;
  return to;
}

function tagsFor(identity: LiveIdentity): string[] {
  if (identity.role === 'teacher') return ['everyone', 'teacher'];
  return ['everyone', 'students', `student:${identity.studentId}`];
}

function validHint(hint: Hint): boolean {
  if (!hint || typeof hint !== 'object') return false;
  if (!Array.isArray(hint.topics) || hint.topics.length === 0 || !hint.topics.every((t) => TOPIC.test(t))) return false;
  if (hint.to !== null && typeof hint.to === 'object') return typeof hint.to.student === 'string' && STUDENT_ID.test(hint.to.student);
  return hint.to === 'teacher' || hint.to === 'students' || hint.to === 'everyone';
}

export class LiveHub extends DurableObject<LiveEnv> {
  constructor(ctx: DurableObjectState, env: LiveEnv) {
    super(ctx, env);
    // Pages send "ping" every 30 s so proxies keep the socket open. The
    // runtime answers without waking the hub.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  // Only the Worker can reach the hub, and it sets the identity header after
  // checking the session cookie and the page's origin.
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected a WebSocket upgrade', { status: 426 });
    }
    let identity: LiveIdentity;
    try {
      identity = JSON.parse(request.headers.get('x-live-identity') ?? '') as LiveIdentity;
    } catch {
      return new Response('Missing identity', { status: 400 });
    }
    const valid =
      identity !== null &&
      typeof identity === 'object' &&
      typeof identity.exp === 'number' &&
      (identity.role === 'teacher' ||
        (identity.role === 'student' && typeof identity.studentId === 'string' && STUDENT_ID.test(identity.studentId)));
    if (!valid) return new Response('Bad identity', { status: 400 });
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) {
      console.error(`LiveHub is full (${MAX_SOCKETS} sockets); refusing a new one`);
      return new Response('Too many live connections', { status: 503 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, tagsFor(identity));
    server.serializeAttachment({ exp: identity.exp });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Sends each hint to the sockets of its audience. Returns how many sends were made. */
  async publish(hints: Hint[]): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    let sent = 0;
    for (const hint of hints) {
      if (!validHint(hint)) {
        console.error('LiveHub ignored a malformed hint', JSON.stringify(hint));
        continue;
      }
      const message = JSON.stringify({ topics: hint.topics });
      for (const socket of this.ctx.getWebSockets(tagFor(hint.to))) {
        const attachment = socket.deserializeAttachment() as { exp?: number } | null;
        if (!attachment || typeof attachment.exp !== 'number' || attachment.exp <= now) {
          closeQuietly(socket, CLOSE_SESSION_ENDED, 'Session ended');
          continue;
        }
        try {
          socket.send(message);
          sent += 1;
        } catch (error) {
          // The socket closed between listing and sending; nothing to do.
          console.warn('LiveHub could not send a hint', error);
        }
      }
    }
    return sent;
  }

  // Pages only send "ping", which the auto-response handles. Anything else
  // is ignored rather than echoed.
  async webSocketMessage(): Promise<void> {}

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    // 1005/1006 are reserved and cannot be sent back.
    closeQuietly(socket, code === 1005 || code === 1006 ? 1000 : code, '');
  }

  async webSocketError(socket: WebSocket, error: unknown): Promise<void> {
    console.warn('LiveHub socket error', error);
    closeQuietly(socket, 1011, 'Socket error');
  }
}

function closeQuietly(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closed.
  }
}

function hub(env: LiveEnv): DurableObjectStub<LiveHub> | null {
  if (!env.LIVE) return null;
  return env.LIVE.get(env.LIVE.idFromName(HUB_NAME));
}

/** Hands an upgrade request to the hub for an identity the caller already checked. */
export async function openLiveSocket(env: LiveEnv, request: Request, identity: LiveIdentity): Promise<Response | null> {
  const stub = hub(env);
  if (!stub) return null;
  const headers = new Headers({ upgrade: 'websocket', 'x-live-identity': JSON.stringify(identity) });
  return stub.fetch(new Request(request.url, { headers }));
}

let warnedMissing = false;

/**
 * Sends hints to the hub. Never rejects: a failure is logged, and pages also
 * poll, so a lost hint only delays an update. Callers pass the promise to
 * ctx.waitUntil so the response is not held up.
 */
export async function publishHints(env: LiveEnv, hints: Hint[]): Promise<void> {
  if (hints.length === 0) return;
  const stub = hub(env);
  if (!stub) {
    if (!warnedMissing) {
      warnedMissing = true;
      console.warn('The LIVE Durable Object binding is missing; pages update by polling only.');
    }
    return;
  }
  try {
    await stub.publish(hints);
  } catch (error) {
    console.error('Could not publish live hints', error);
  }
}
