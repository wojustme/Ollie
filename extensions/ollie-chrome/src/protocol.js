// @ts-check

/** Native Messaging host identifier registered by Ollie Desktop. */
export const NATIVE_HOST_NAME = "com.ollie.browser_bridge";

/** Current wire protocol version. */
export const PROTOCOL_VERSION = 1;

/** Messages larger than this serialized UTF-8 byte count are chunked. */
export const CHUNK_THRESHOLD_BYTES = 512 * 1024;

/**
 * Raw UTF-8 slice size per chunk. Divisible by 3 (524,286 = 174,762 * 3) so
 * non-final base64 slices have zero '=' padding and produce ~683 KiB JSON
 * frames — identical whether a peer decodes per-chunk or concatenates base64.
 */
export const RAW_CHUNK_BYTES = 512 * 1024 - 2;

/** Maximum allowed serialized UTF-8 size of a single reassembled message (32 MiB). */
export const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

/** Heartbeat ping interval in milliseconds. */
export const HEARTBEAT_INTERVAL_MS = 20_000;

/** Default expiration timeout for incomplete chunk streams. */
export const DEFAULT_CHUNK_TIMEOUT_MS = 60_000;

const MAX_PENDING_STREAMS = 32;
const MAX_CHUNKS_PER_MESSAGE = 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/**
 * @typedef {{
 *   type: "hello";
 *   protocolVersion: number;
 *   extensionId: string;
 *   extensionVersion: string;
 *   browser: string;
 *   peerId?: string;
 *   force?: boolean;
 * }} HelloMessage
 */

/**
 * @typedef {{
 *   type: "welcome";
 *   protocolVersion: number;
 *   desktopVersion: string;
 *   pid: number;
 *   locale?: string;
 *   groupNewTabs?: boolean;
 * }} WelcomeMessage
 */

/**
 * @typedef {{
 *   type: "status";
 *   state: "desktop_offline" | string;
 * }} StatusMessage
 */

/**
 * @typedef {{
 *   type: "ping";
 *   ts: number;
 * }} PingMessage
 */

/**
 * @typedef {{
 *   type: "pong";
 *   ts: number;
 * }} PongMessage
 */

/**
 * @typedef {{
 *   type: "config";
 *   locale?: string;
 *   groupNewTabs?: boolean;
 * }} ConfigMessage
 */

/**
 * @typedef {{
 *   type: "cdp";
 *   payload: Record<string, unknown>;
 * }} CdpWireMessage
 */

/**
 * @typedef {{
 *   type: "chunk";
 *   id: string;
 *   index: number;
 *   total: number;
 *   encoding: "base64";
 *   data: string;
 * }} ChunkMessage
 */

/**
 * @typedef {HelloMessage | WelcomeMessage | StatusMessage | PingMessage | PongMessage | ConfigMessage | CdpWireMessage | ChunkMessage | ({ type: string } & Record<string, unknown>)} WireMessage
 */

/**
 * Convert a Uint8Array to a standard Base64 string without exceeding call-stack limits.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  const step = 0x8000;
  /** @type {string[]} */
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += step) {
    const slice = bytes.subarray(offset, offset + step);
    let str = "";
    for (let i = 0; i < slice.length; i += 1) {
      str += String.fromCharCode(slice[i] ?? 0);
    }
    parts.push(str);
  }
  return btoa(parts.join(""));
}

/**
 * Decode a strict Base64 string into a Uint8Array.
 * @param {string} base64
 * @returns {Uint8Array}
 */
export function base64ToBytes(base64) {
  if (
    typeof base64 !== "string" ||
    base64.length % 4 !== 0 ||
    !BASE64_PATTERN.test(base64)
  ) {
    throw new Error("Invalid base64 chunk payload");
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Generate a unique chunk stream identifier.
 * @returns {string}
 */
function createChunkId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const rand = Math.random().toString(16).slice(2);
  return `chunk-${Date.now().toString(16)}-${rand}`;
}

/**
 * Detect Chromium browser family for the handshake hello envelope.
 * @param {string} [userAgent]
 * @returns {string}
 */
export function detectBrowserName(
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "",
) {
  if (/\bEdg\//.test(userAgent)) {
    return "edge";
  }
  if (/\bBrave\b/i.test(userAgent)) {
    return "brave";
  }
  if (/\bArc\b/i.test(userAgent)) {
    return "arc";
  }
  return "chrome";
}

/**
 * @param {{ extensionId: string; extensionVersion: string; browser?: string; peerId?: string; force?: boolean }} params
 * @returns {HelloMessage}
 */
export function createHelloMessage({
  extensionId,
  extensionVersion,
  browser = detectBrowserName(),
  peerId,
  force,
}) {
  /** @type {HelloMessage} */
  const msg = {
    type: "hello",
    protocolVersion: PROTOCOL_VERSION,
    extensionId,
    extensionVersion,
    browser,
  };
  if (typeof peerId === "string" && peerId.length > 0) {
    msg.peerId = peerId;
  }
  if (force === true) {
    msg.force = true;
  }
  return msg;
}

/**
 * @param {number} [ts]
 * @returns {PingMessage}
 */
export function createPingMessage(ts = Date.now()) {
  return { type: "ping", ts };
}

/**
 * @param {number} ts
 * @returns {PongMessage}
 */
export function createPongMessage(ts) {
  return { type: "pong", ts };
}

/**
 * @param {{ locale?: string; groupNewTabs?: boolean }} config
 * @returns {ConfigMessage}
 */
export function createConfigMessage(config) {
  /** @type {ConfigMessage} */
  const msg = { type: "config" };
  if (typeof config.locale === "string" && config.locale.length > 0) {
    msg.locale = config.locale;
  }
  if (typeof config.groupNewTabs === "boolean") {
    msg.groupNewTabs = config.groupNewTabs;
  }
  return msg;
}

/**
 * @param {Record<string, unknown>} payload
 * @returns {CdpWireMessage}
 */
export function createCdpMessage(payload) {
  return { type: "cdp", payload };
}

/**
 * Check whether a value is a non-null plain record with a string `type`.
 * @param {unknown} value
 * @returns {value is WireMessage}
 */
export function isWireMessage(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (/** @type {Record<string, unknown>} */ (value).type) === "string"
  );
}

/**
 * Encode an outbound wire message into either a single direct frame or a sequence
 * of base64 chunk envelopes when its UTF-8 size exceeds `chunkThresholdBytes`.
 *
 * @param {WireMessage} message
 * @param {{
 *   chunkThresholdBytes?: number;
 *   rawChunkBytes?: number;
 *   maxMessageBytes?: number;
 *   chunkId?: string;
 * }} [options]
 * @returns {WireMessage[]}
 */
export function encodeWireMessages(message, options = {}) {
  const chunkThresholdBytes =
    options.chunkThresholdBytes ?? CHUNK_THRESHOLD_BYTES;
  const rawChunkBytes = options.rawChunkBytes ?? RAW_CHUNK_BYTES;
  const maxMessageBytes = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;

  if (!isWireMessage(message)) {
    throw new Error("Outbound wire message must be an object with a string type");
  }
  if (!Number.isInteger(rawChunkBytes) || rawChunkBytes <= 0) {
    throw new Error("rawChunkBytes must be a positive integer");
  }

  const serialized = JSON.stringify(message);
  const utf8Bytes = textEncoder.encode(serialized);

  if (utf8Bytes.byteLength > maxMessageBytes) {
    throw new Error(
      `Message size ${utf8Bytes.byteLength} exceeds max ${maxMessageBytes} bytes`,
    );
  }

  if (utf8Bytes.byteLength <= chunkThresholdBytes) {
    return [message];
  }

  const total = Math.ceil(utf8Bytes.byteLength / rawChunkBytes);
  if (total > MAX_CHUNKS_PER_MESSAGE) {
    throw new Error(`Chunk count ${total} exceeds maximum ${MAX_CHUNKS_PER_MESSAGE}`);
  }

  const id = options.chunkId ?? createChunkId();
  /** @type {ChunkMessage[]} */
  const chunks = [];

  for (let index = 0; index < total; index += 1) {
    const start = index * rawChunkBytes;
    const end = Math.min(start + rawChunkBytes, utf8Bytes.byteLength);
    chunks.push({
      type: "chunk",
      id,
      index,
      total,
      encoding: "base64",
      data: bytesToBase64(utf8Bytes.subarray(start, end)),
    });
  }

  return chunks;
}

/**
 * @typedef {{
 *   total: number;
 *   parts: (string | undefined)[];
 *   received: number;
 *   estimatedBytes: number;
 *   hasIntermediatePadding: boolean;
 *   createdAt: number;
 * }} PendingChunkStream
 */

/**
 * Stateful reassembler for inbound Native Messaging frames supporting both
 * unchunked envelopes and multi-part base64 chunk sequences up to 32 MiB.
 */
export class ChunkReassembler {
  /** @type {Map<string, PendingChunkStream>} */
  #pending = new Map();

  /** @type {number} */
  #maxMessageBytes;

  /** @type {number} */
  #chunkTimeoutMs;

  /** @type {number} */
  #maxPendingStreams;

  /** @type {number} */
  #maxChunks;

  /**
   * @param {{
   *   maxMessageBytes?: number;
   *   chunkTimeoutMs?: number;
   *   maxPendingStreams?: number;
   *   maxChunks?: number;
   * }} [options]
   */
  constructor(options = {}) {
    this.#maxMessageBytes = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
    this.#chunkTimeoutMs = options.chunkTimeoutMs ?? DEFAULT_CHUNK_TIMEOUT_MS;
    this.#maxPendingStreams = options.maxPendingStreams ?? MAX_PENDING_STREAMS;
    this.#maxChunks = options.maxChunks ?? MAX_CHUNKS_PER_MESSAGE;
  }

  /** @returns {number} */
  get pendingCount() {
    return this.#pending.size;
  }

  /**
   * Drop stale incomplete chunk streams older than `chunkTimeoutMs`.
   * @param {number} [now]
   */
  pruneExpired(now = Date.now()) {
    for (const [id, entry] of this.#pending) {
      if (now - entry.createdAt > this.#chunkTimeoutMs) {
        this.#pending.delete(id);
      }
    }
  }

  /** Clear all buffered incomplete chunks. */
  clear() {
    this.#pending.clear();
  }

  /**
   * Process one incoming wire frame.
   *
   * @param {unknown} rawMessage
   * @param {number} [now]
   * @returns {{ complete: true; message: WireMessage } | { complete: false }}
   */
  push(rawMessage, now = Date.now()) {
    if (!isWireMessage(rawMessage)) {
      throw new Error("Incoming wire frame must be a JSON object with a string type");
    }

    if (rawMessage.type !== "chunk") {
      return { complete: true, message: rawMessage };
    }

    this.pruneExpired(now);

    const id = rawMessage["id"];
    const index = rawMessage["index"];
    const total = rawMessage["total"];
    const encoding = rawMessage["encoding"];
    const data = rawMessage["data"];

    if (typeof id !== "string" || id.length === 0 || id.length > 128) {
      throw new Error("Invalid chunk id");
    }
    if (encoding !== "base64") {
      throw new Error(`Unsupported chunk encoding: ${String(encoding)}`);
    }
    if (
      typeof total !== "number" ||
      !Number.isInteger(total) ||
      total < 1 ||
      total > this.#maxChunks
    ) {
      throw new Error(`Invalid chunk total: ${String(total)}`);
    }
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= total
    ) {
      throw new Error(`Invalid chunk index ${String(index)} for total ${total}`);
    }
    if (typeof data !== "string" || !BASE64_PATTERN.test(data)) {
      throw new Error("Invalid base64 characters in chunk data");
    }

    let entry = this.#pending.get(id);
    if (!entry) {
      if (this.#pending.size >= this.#maxPendingStreams) {
        throw new Error("Too many concurrent incomplete chunk streams");
      }
      entry = {
        total,
        parts: new Array(total),
        received: 0,
        estimatedBytes: 0,
        hasIntermediatePadding: false,
        createdAt: now,
      };
      this.#pending.set(id, entry);
    } else if (entry.total !== total) {
      this.#pending.delete(id);
      throw new Error(`Chunk total mismatch for stream ${id}`);
    }

    if (entry.parts[index] !== undefined) {
      this.#pending.delete(id);
      throw new Error(`Duplicate chunk index ${index} for stream ${id}`);
    }

    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    if (padding > 0 && index < total - 1) {
      entry.hasIntermediatePadding = true;
    }

    const approxBytes = Math.max(0, Math.floor((data.length * 3) / 4) - padding);
    entry.estimatedBytes += approxBytes;
    if (entry.estimatedBytes > this.#maxMessageBytes) {
      this.#pending.delete(id);
      throw new Error(
        `Reassembled chunk stream ${id} exceeds maximum size of ${this.#maxMessageBytes} bytes`,
      );
    }

    entry.parts[index] = data;
    entry.received += 1;

    if (entry.received < entry.total) {
      return { complete: false };
    }

    this.#pending.delete(id);

    const decodedBytes = this.#reassembleBytes(entry);
    if (decodedBytes.byteLength > this.#maxMessageBytes) {
      throw new Error(
        `Reassembled message size ${decodedBytes.byteLength} exceeds maximum ${this.#maxMessageBytes} bytes`,
      );
    }

    let parsed;
    try {
      const text = textDecoder.decode(decodedBytes);
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(
        `Failed to decode reassembled chunk stream ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!isWireMessage(parsed) || parsed.type === "chunk") {
      throw new Error(`Reassembled chunk stream ${id} did not contain a valid wire message`);
    }

    return { complete: true, message: parsed };
  }

  /**
   * Reassemble all base64 parts into raw UTF-8 bytes.
   * Supports both per-chunk base64 encoding and whole-string base64 slicing.
   * @param {PendingChunkStream} entry
   * @returns {Uint8Array}
   */
  #reassembleBytes(entry) {
    /** @type {string[]} */
    const ordered = [];
    let allQuadAligned = true;

    for (let i = 0; i < entry.total; i += 1) {
      const part = entry.parts[i];
      if (typeof part !== "string") {
        throw new Error(`Missing chunk index ${i}`);
      }
      if (part.length % 4 !== 0) {
        allQuadAligned = false;
      }
      ordered.push(part);
    }

    if (entry.hasIntermediatePadding || allQuadAligned) {
      /** @type {Uint8Array[]} */
      const slices = [];
      let totalLength = 0;
      for (const part of ordered) {
        const bytes = base64ToBytes(part);
        totalLength += bytes.byteLength;
        if (totalLength > this.#maxMessageBytes) {
          throw new Error(
            `Reassembled message size ${totalLength} exceeds maximum ${this.#maxMessageBytes} bytes`,
          );
        }
        slices.push(bytes);
      }
      const combined = new Uint8Array(totalLength);
      let offset = 0;
      for (const slice of slices) {
        combined.set(slice, offset);
        offset += slice.byteLength;
      }
      return combined;
    }

    return base64ToBytes(ordered.join(""));
  }
}
