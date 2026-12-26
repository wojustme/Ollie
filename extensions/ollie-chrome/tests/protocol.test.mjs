import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHUNK_THRESHOLD_BYTES,
  ChunkReassembler,
  MAX_MESSAGE_BYTES,
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  RAW_CHUNK_BYTES,
  base64ToBytes,
  bytesToBase64,
  createCdpMessage,
  createConfigMessage,
  createHelloMessage,
  createPingMessage,
  createPongMessage,
  detectBrowserName,
  encodeWireMessages,
} from "../src/protocol.js";

describe("protocol wire envelopes", () => {
  it("constructs exact protocol v1 message envelopes", () => {
    assert.equal(NATIVE_HOST_NAME, "com.ollie.browser_bridge");
    assert.equal(PROTOCOL_VERSION, 1);
    assert.equal(RAW_CHUNK_BYTES % 3, 0, "RAW_CHUNK_BYTES must be divisible by 3");

    const hello = createHelloMessage({
      extensionId: "ibljclceabclpfcnffhfimhpcbcddmon",
      extensionVersion: "1.2.1",
      browser: "chrome",
    });
    assert.deepEqual(hello, {
      type: "hello",
      protocolVersion: 1,
      extensionId: "ibljclceabclpfcnffhfimhpcbcddmon",
      extensionVersion: "1.2.1",
      browser: "chrome",
    });

    assert.deepEqual(createPingMessage(1700000000000), {
      type: "ping",
      ts: 1700000000000,
    });
    assert.deepEqual(createPongMessage(1700000000000), {
      type: "pong",
      ts: 1700000000000,
    });
    assert.deepEqual(
      createConfigMessage({ locale: "zh-CN", groupNewTabs: true }),
      { type: "config", locale: "zh-CN", groupNewTabs: true },
    );
    assert.deepEqual(createCdpMessage({ id: 1, method: "Target.getTargets" }), {
      type: "cdp",
      payload: { id: 1, method: "Target.getTargets" },
    });

    assert.equal(detectBrowserName("Mozilla/5.0 Chrome/130.0.0.0"), "chrome");
    assert.equal(detectBrowserName("Mozilla/5.0 Chrome/130.0.0.0 Edg/130.0.0.0"), "edge");
    assert.equal(detectBrowserName("Mozilla/5.0 Brave Chrome/130.0"), "brave");
  });

  it("passes small messages through unchunked", () => {
    const msg = createCdpMessage({ id: 42, result: { ok: true } });
    const frames = encodeWireMessages(msg);
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0], msg);

    const reassembler = new ChunkReassembler();
    const out = reassembler.push(frames[0]);
    assert.equal(out.complete, true);
    assert.deepEqual(out.message, msg);
  });
});

describe("protocol chunking & reassembly", () => {
  it("chunks and reassembles >1 MiB Retina screenshot payloads under Chrome's 1 MiB frame limit", () => {
    // ~1.6 MiB payload simulating a large full-page PNG screenshot response.
    const bigData = "A".repeat(1_600_000);
    const original = createCdpMessage({
      id: 99,
      sessionId: "ext-sess-1",
      result: { data: bigData },
    });

    const frames = encodeWireMessages(original);
    assert.ok(frames.length >= 4, `expected >= 4 chunks, got ${frames.length}`);

    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      assert.equal(frame.type, "chunk");
      assert.equal(frame.index, i);
      assert.equal(frame.total, frames.length);
      assert.equal(frame.encoding, "base64");
      const frameUtf8Len = Buffer.byteLength(JSON.stringify(frame), "utf8");
      assert.ok(
        frameUtf8Len < 768 * 1024,
        `chunk ${i} JSON frame ${frameUtf8Len} bytes should stay below 768 KiB`,
      );
      if (i < frames.length - 1) {
        assert.ok(
          !String(frame.data).includes("="),
          `non-final chunk ${i} must have zero base64 padding`,
        );
      }
    }

    // Reassemble out of order to verify index-based ordering.
    const reassembler = new ChunkReassembler();
    const shuffled = [...frames].reverse();
    let result = null;
    for (let i = 0; i < shuffled.length; i += 1) {
      const step = reassembler.push(shuffled[i]);
      if (i < shuffled.length - 1) {
        assert.equal(step.complete, false);
      } else {
        assert.equal(step.complete, true);
        result = step.message;
      }
    }

    assert.deepEqual(result, original);
    assert.equal(reassembler.pendingCount, 0);
  });

  it("handles multibyte UTF-8 / CJK split across chunk boundaries and concurrent streams", () => {
    const cjkPayload = "你好Ollie🚀".repeat(25_000); // > 512 KiB in UTF-8
    const msgA = createCdpMessage({ id: 1, result: { text: cjkPayload } });
    const msgB = createCdpMessage({ id: 2, result: { text: "B".repeat(600_000) } });

    const framesA = encodeWireMessages(msgA, {
      chunkThresholdBytes: 1024,
      rawChunkBytes: 999, // multiple of 3, splits multi-byte chars across slices
    });
    const framesB = encodeWireMessages(msgB, {
      chunkThresholdBytes: 1024,
      rawChunkBytes: 150_000,
    });

    assert.ok(framesA.length > 10);
    assert.ok(framesB.length > 2);

    const reassembler = new ChunkReassembler();
    /** @type {unknown[]} */
    const completed = [];
    const maxLen = Math.max(framesA.length, framesB.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (i < framesA.length) {
        const res = reassembler.push(framesA[i]);
        if (res.complete) completed.push(res.message);
      }
      if (i < framesB.length) {
        const res = reassembler.push(framesB[i]);
        if (res.complete) completed.push(res.message);
      }
    }

    assert.equal(completed.length, 2);
    assert.deepEqual(
      completed.find((m) => m.payload.id === 1),
      msgA,
    );
    assert.deepEqual(
      completed.find((m) => m.payload.id === 2),
      msgB,
    );
  });

  it("reassembles both per-chunk padded base64 and arbitrary whole-string base64 slices", () => {
    const msg = createCdpMessage({
      id: 7,
      result: { summary: "Interop check 中文 — ".repeat(120) },
    });
    const utf8 = new TextEncoder().encode(JSON.stringify(msg));

    // Case 1: Peer base64-encodes non-multiple-of-3 raw byte slices (intermediate '=' padding).
    const paddedReassembler = new ChunkReassembler();
    const sliceSize = 100; // 100 % 3 !== 0 -> '=' padding on intermediate chunks
    const total1 = Math.ceil(utf8.length / sliceSize);
    let out1 = null;
    for (let i = 0; i < total1; i += 1) {
      const part = bytesToBase64(utf8.subarray(i * sliceSize, (i + 1) * sliceSize));
      const res = paddedReassembler.push({
        type: "chunk",
        id: "padded-stream",
        index: i,
        total: total1,
        encoding: "base64",
        data: part,
      });
      if (res.complete) out1 = res.message;
    }
    assert.deepEqual(out1, msg);

    // Case 2: Peer base64-encodes whole payload then slices at non-4-byte boundaries.
    const wholeB64 = bytesToBase64(utf8);
    const b64Slice = 103; // not divisible by 4
    const total2 = Math.ceil(wholeB64.length / b64Slice);
    const wholeReassembler = new ChunkReassembler();
    let out2 = null;
    for (let i = 0; i < total2; i += 1) {
      const res = wholeReassembler.push({
        type: "chunk",
        id: "whole-b64-stream",
        index: i,
        total: total2,
        encoding: "base64",
        data: wholeB64.slice(i * b64Slice, (i + 1) * b64Slice),
      });
      if (res.complete) out2 = res.message;
    }
    assert.deepEqual(out2, msg);
  });

  it("rejects invalid chunks, oversized payloads, duplicates, and nested chunks", () => {
    const reassembler = new ChunkReassembler({ maxMessageBytes: 1024 });

    assert.throws(() => reassembler.push(null), /JSON object/);
    assert.throws(() => reassembler.push({}), /JSON object/);
    assert.throws(
      () =>
        reassembler.push({
          type: "chunk",
          id: "",
          index: 0,
          total: 1,
          encoding: "base64",
          data: "e30=",
        }),
      /Invalid chunk id/,
    );
    assert.throws(
      () =>
        reassembler.push({
          type: "chunk",
          id: "bad-enc",
          index: 0,
          total: 1,
          encoding: "utf8",
          data: "e30=",
        }),
      /Unsupported chunk encoding/,
    );
    assert.throws(
      () =>
        reassembler.push({
          type: "chunk",
          id: "bad-idx",
          index: 2,
          total: 2,
          encoding: "base64",
          data: "e30=",
        }),
      /Invalid chunk index/,
    );
    assert.throws(
      () =>
        reassembler.push({
          type: "chunk",
          id: "bad-b64",
          index: 0,
          total: 1,
          encoding: "base64",
          data: "!!!not-valid-base64!!!",
        }),
      /Invalid base64/,
    );
    assert.throws(() => base64ToBytes("abc"), /Invalid base64/);

    // Duplicate index
    reassembler.push({
      type: "chunk",
      id: "dup",
      index: 0,
      total: 2,
      encoding: "base64",
      data: "AAAA",
    });
    assert.throws(
      () =>
        reassembler.push({
          type: "chunk",
          id: "dup",
          index: 0,
          total: 2,
          encoding: "base64",
          data: "AAAA",
        }),
      /Duplicate chunk index/,
    );

    // Total mismatch
    reassembler.push({
      type: "chunk",
      id: "mismatch",
      index: 0,
      total: 2,
      encoding: "base64",
      data: "AAAA",
    });
    assert.throws(
      () =>
        reassembler.push({
          type: "chunk",
          id: "mismatch",
          index: 1,
          total: 3,
          encoding: "base64",
          data: "AAAA",
        }),
      /total mismatch/,
    );

    // Oversized reassembly
    const hugeChunk = bytesToBase64(new Uint8Array(1200));
    assert.throws(
      () =>
        reassembler.push({
          type: "chunk",
          id: "oversized",
          index: 0,
          total: 1,
          encoding: "base64",
          data: hugeChunk,
        }),
      /exceeds maximum/,
    );

    // Oversized outbound message
    assert.throws(
      () =>
        encodeWireMessages(createCdpMessage({ data: "x".repeat(2048) }), {
          maxMessageBytes: 1024,
        }),
      /exceeds max/,
    );

    // Nested chunk payload rejected
    const nested = bytesToBase64(
      new TextEncoder().encode(
        JSON.stringify({
          type: "chunk",
          id: "inner",
          index: 0,
          total: 1,
          encoding: "base64",
          data: "e30=",
        }),
      ),
    );
    assert.throws(
      () =>
        reassembler.push({
          type: "chunk",
          id: "outer",
          index: 0,
          total: 1,
          encoding: "base64",
          data: nested,
        }),
      /valid wire message/,
    );

    // Stale stream pruning
    const expiring = new ChunkReassembler({ chunkTimeoutMs: 100 });
    expiring.push(
      {
        type: "chunk",
        id: "stale",
        index: 0,
        total: 2,
        encoding: "base64",
        data: "AAAA",
      },
      1_000,
    );
    assert.equal(expiring.pendingCount, 1);
    expiring.pruneExpired(1_200);
    assert.equal(expiring.pendingCount, 0);

    assert.equal(CHUNK_THRESHOLD_BYTES, 512 * 1024);
    assert.equal(MAX_MESSAGE_BYTES, 32 * 1024 * 1024);
  });
});
