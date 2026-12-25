//! Zero-dependency pure-Rust RFC 6455 WebSocket client and lightweight HTTP/1.1 localhost JSON GET helper.

use crate::error::{BrowserError, BrowserResult};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use bytes::{Buf, BufMut, BytesMut};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::TcpStream;
use url::Url;
use uuid::Uuid;

/// Maximum WebSocket frame / message payload size (32 MiB to accommodate Retina full-page screenshots).
pub const MAX_FRAME_PAYLOAD_BYTES: usize = 32 * 1024 * 1024;

const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const MAX_HTTP_BODY_BYTES: usize = 8 * 1024 * 1024;
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OPCODE_CONTINUATION: u8 = 0x0;
const OPCODE_TEXT: u8 = 0x1;
const OPCODE_BINARY: u8 = 0x2;
const OPCODE_CLOSE: u8 = 0x8;
const OPCODE_PING: u8 = 0x9;
const OPCODE_PONG: u8 = 0xA;

/// Pure-Rust FIPS 180-4 SHA-1 hash implementation (used exclusively for RFC 6455 `Sec-WebSocket-Accept`).
pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0x00);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 80];
    let (chunks, _) = padded.as_chunks::<64>();
    for chunk in chunks {
        let (words, _) = chunk.as_chunks::<4>();
        for (i, word) in words.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC_u32),
                _ => (b ^ c ^ d, 0xCA62_C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }

        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

/// Compute the RFC 6455 `Sec-WebSocket-Accept` header value from a `Sec-WebSocket-Key`.
pub fn compute_websocket_accept(sec_websocket_key: &str) -> String {
    let mut input = Vec::with_capacity(sec_websocket_key.len() + WS_GUID.len());
    input.extend_from_slice(sec_websocket_key.trim().as_bytes());
    input.extend_from_slice(WS_GUID.as_bytes());
    let digest = sha1(&input);
    BASE64_STANDARD.encode(digest)
}

/// Perform a lightweight HTTP/1.1 GET request (e.g. `/json/version` or `/json/list`) and parse JSON.
pub async fn http_get_json(
    host: &str,
    port: u16,
    path: &str,
    timeout: Duration,
) -> BrowserResult<serde_json::Value> {
    let body = http_get_bytes(host, port, path, timeout).await?;
    serde_json::from_slice(&body).map_err(|err| {
        BrowserError::Http(format!(
            "Failed to decode JSON from http://{}:{}{}: {err}",
            host, port, path
        ))
    })
}

/// Perform an HTTP/1.1 GET request and return the response body bytes.
pub async fn http_get_bytes(
    host: &str,
    port: u16,
    path: &str,
    timeout: Duration,
) -> BrowserResult<Vec<u8>> {
    let normalized_path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };

    tokio::time::timeout(timeout, async move {
        let mut stream = TcpStream::connect((host, port)).await.map_err(|err| {
            BrowserError::Http(format!("Failed to connect to {host}:{port}: {err}"))
        })?;
        let _ = stream.set_nodelay(true);

        let host_header = format_host_header(host, port);
        let req = format!(
            "GET {normalized_path} HTTP/1.1\r\nHost: {host_header}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
        );
        stream
            .write_all(req.as_bytes())
            .await
            .map_err(|err| BrowserError::Http(format!("Failed writing HTTP request: {err}")))?;
        stream
            .flush()
            .await
            .map_err(|err| BrowserError::Http(format!("Failed flushing HTTP request: {err}")))?;

        let mut buf = Vec::with_capacity(4096);
        let mut tmp = [0u8; 4096];
        let mut parsed_head: Option<(usize, ParsedHttpResponseHead, bool, Option<usize>)> = None;

        loop {
            // Stop reading immediately once Content-Length or chunked body is complete
            // (Chrome's DevTools HTTP server keeps TCP connections alive even on `Connection: close`).
            if let Some((body_offset, _, is_chunked, content_length)) = &parsed_head {
                let raw_body = &buf[*body_offset..];
                if let Some(len) = content_length {
                    if raw_body.len() >= *len {
                        break;
                    }
                } else if *is_chunked && decode_chunked_body(raw_body).is_ok() {
                    break;
                }
            }

            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|err| BrowserError::Http(format!("Failed reading HTTP response: {err}")))?;
            if n == 0 {
                break;
            }
            if buf.len() + n > MAX_HTTP_HEADER_BYTES + MAX_HTTP_BODY_BYTES {
                return Err(BrowserError::Http("HTTP response exceeded maximum size".into()));
            }
            buf.extend_from_slice(&tmp[..n]);

            if parsed_head.is_none() {
                if let Some(header_end) = find_header_end(&buf) {
                    let parsed = parse_http_response_head(&buf[..header_end])?;
                    let mut is_chunked = false;
                    let mut content_length: Option<usize> = None;
                    for (name, val) in &parsed.headers {
                        if name.eq_ignore_ascii_case("transfer-encoding") {
                            if val.to_ascii_lowercase().contains("chunked") {
                                is_chunked = true;
                            }
                        } else if name.eq_ignore_ascii_case("content-length") {
                            content_length = val.trim().parse::<usize>().ok();
                        }
                    }
                    parsed_head = Some((header_end + 4, parsed, is_chunked, content_length));
                }
            }
        }

        let (body_offset, parsed, is_chunked, content_length) = parsed_head
            .ok_or_else(|| BrowserError::Http("Incomplete HTTP response headers".into()))?;

        let status = parsed.status_code;
        if !(200..300).contains(&status) {
            return Err(BrowserError::Http(format!(
                "HTTP GET {normalized_path} returned status {status}"
            )));
        }

        let raw_body = &buf[body_offset..];
        if is_chunked {
            decode_chunked_body(raw_body)
        } else if let Some(len) = content_length {
            if raw_body.len() < len {
                return Err(BrowserError::Http(format!(
                    "Truncated HTTP body: expected {len} bytes, got {}",
                    raw_body.len()
                )));
            }
            Ok(raw_body[..len].to_vec())
        } else {
            Ok(raw_body.to_vec())
        }
    })
    .await
    .map_err(|_| BrowserError::Timeout {
        context: format!("HTTP GET http://{host}:{port}{path}"),
        timeout_ms: timeout.as_millis() as u64,
    })?
}

fn decode_chunked_body(mut data: &[u8]) -> BrowserResult<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let Some(crlf_pos) = find_crlf(data) else {
            return Err(BrowserError::Http("Malformed chunked HTTP body".into()));
        };
        let size_line = std::str::from_utf8(&data[..crlf_pos])
            .map_err(|_| BrowserError::Http("Non-UTF-8 chunk size".into()))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| BrowserError::Http(format!("Invalid chunk size '{size_hex}'")))?;
        data = &data[crlf_pos + 2..];
        if chunk_size == 0 {
            break;
        }
        if data.len() < chunk_size + 2 {
            return Err(BrowserError::Http("Truncated HTTP chunk".into()));
        }
        out.extend_from_slice(&data[..chunk_size]);
        data = &data[chunk_size + 2..];
    }
    Ok(out)
}

fn find_crlf(bytes: &[u8]) -> Option<usize> {
    bytes.windows(2).position(|w| w == b"\r\n")
}

fn find_header_end(bytes: &[u8]) -> Option<usize> {
    bytes.windows(4).position(|w| w == b"\r\n\r\n")
}

struct ParsedHttpResponseHead {
    status_code: u16,
    headers: Vec<(String, String)>,
}

fn parse_http_response_head(head_bytes: &[u8]) -> BrowserResult<ParsedHttpResponseHead> {
    let head = std::str::from_utf8(head_bytes)
        .map_err(|_| BrowserError::Http("Non-UTF-8 HTTP response headers".into()))?;
    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| BrowserError::Http("Empty HTTP response".into()))?;
    let mut parts = status_line.split_whitespace();
    let http_ver = parts
        .next()
        .ok_or_else(|| BrowserError::Http("Malformed HTTP status line".into()))?;
    if !http_ver.starts_with("HTTP/1.") {
        return Err(BrowserError::Http(format!(
            "Unsupported HTTP version in status line: '{http_ver}'"
        )));
    }
    let status_code = parts
        .next()
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| BrowserError::Http(format!("Invalid HTTP status line: '{status_line}'")))?;

    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((name, val)) = line.split_once(':') {
            headers.push((name.trim().to_string(), val.trim().to_string()));
        }
    }

    Ok(ParsedHttpResponseHead {
        status_code,
        headers,
    })
}

fn format_host_header(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// Incoming high-level WebSocket event yielded by [`WsReader::read_event`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsIncoming {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close(Option<u16>, String),
}

/// High-level data message yielded by [`WsStream::next_message`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WsMessage {
    Text(String),
    Binary(Vec<u8>),
}

/// Bidirectional async RFC 6455 WebSocket stream over `tokio::net::TcpStream`.
pub struct WsStream {
    reader: WsReader,
    writer: WsWriter,
}

impl WsStream {
    /// Connect to a `ws://` URL and perform the RFC 6455 HTTP 101 upgrade handshake.
    pub async fn connect(ws_url: &str, timeout: Duration) -> BrowserResult<Self> {
        let parsed = Url::parse(ws_url).map_err(|err| BrowserError::InvalidUrl {
            url: ws_url.to_string(),
            reason: err.to_string(),
        })?;

        match parsed.scheme() {
            "ws" => {}
            other => {
                return Err(BrowserError::InvalidUrl {
                    url: ws_url.to_string(),
                    reason: format!("Unsupported WebSocket scheme '{other}' (expected 'ws')"),
                });
            }
        }

        let host = parsed
            .host_str()
            .ok_or_else(|| BrowserError::InvalidUrl {
                url: ws_url.to_string(),
                reason: "Missing host".into(),
            })?
            .to_string();
        let port = parsed.port_or_known_default().unwrap_or(80);
        let mut resource = parsed.path().to_string();
        if resource.is_empty() {
            resource.push('/');
        }
        if let Some(q) = parsed.query() {
            resource.push('?');
            resource.push_str(q);
        }

        tokio::time::timeout(timeout, async move {
            let connect_host = host.trim_start_matches('[').trim_end_matches(']');
            let mut stream = TcpStream::connect((connect_host, port))
                .await
                .map_err(|err| {
                    BrowserError::WebSocket(format!("TCP connect to {host}:{port} failed: {err}"))
                })?;
            let _ = stream.set_nodelay(true);

            let nonce = Uuid::new_v4().into_bytes();
            let key = BASE64_STANDARD.encode(nonce);
            let expected_accept = compute_websocket_accept(&key);
            let host_header = format_host_header(connect_host, port);

            let handshake = format!(
                "GET {resource} HTTP/1.1\r\n\
                 Host: {host_header}\r\n\
                 Upgrade: websocket\r\n\
                 Connection: Upgrade\r\n\
                 Sec-WebSocket-Key: {key}\r\n\
                 Sec-WebSocket-Version: 13\r\n\r\n"
            );

            stream
                .write_all(handshake.as_bytes())
                .await
                .map_err(|err| {
                    BrowserError::WebSocket(format!("Failed writing WS handshake: {err}"))
                })?;
            stream.flush().await.map_err(|err| {
                BrowserError::WebSocket(format!("Failed flushing WS handshake: {err}"))
            })?;

            let mut buf = BytesMut::with_capacity(4096);
            let mut tmp = [0u8; 4096];
            let header_end = loop {
                if let Some(pos) = find_header_end(&buf) {
                    break pos + 4;
                }
                if buf.len() >= MAX_HTTP_HEADER_BYTES {
                    return Err(BrowserError::WebSocket(
                        "WebSocket handshake headers exceeded maximum size".into(),
                    ));
                }
                let n = stream.read(&mut tmp).await.map_err(|err| {
                    BrowserError::WebSocket(format!("Failed reading WS handshake: {err}"))
                })?;
                if n == 0 {
                    return Err(BrowserError::WebSocket(
                        "Connection closed before completing WebSocket handshake".into(),
                    ));
                }
                buf.extend_from_slice(&tmp[..n]);
            };

            let parsed_head = parse_http_response_head(&buf[..header_end - 4])
                .map_err(|err| BrowserError::WebSocket(format!("Malformed WS handshake: {err}")))?;
            let parsed_len = header_end;

            let status = parsed_head.status_code;
            if status != 101 {
                return Err(BrowserError::WebSocket(format!(
                    "Expected HTTP 101 Switching Protocols, got {status}"
                )));
            }

            let mut has_upgrade = false;
            let mut has_connection = false;
            let mut accept_value: Option<String> = None;

            for (name, val) in &parsed_head.headers {
                if name.eq_ignore_ascii_case("upgrade") {
                    if val.trim().eq_ignore_ascii_case("websocket") {
                        has_upgrade = true;
                    }
                } else if name.eq_ignore_ascii_case("connection") {
                    if val
                        .split(',')
                        .any(|part| part.trim().eq_ignore_ascii_case("upgrade"))
                    {
                        has_connection = true;
                    }
                } else if name.eq_ignore_ascii_case("sec-websocket-accept") {
                    accept_value = Some(val.trim().to_string());
                }
            }

            if !has_upgrade || !has_connection {
                return Err(BrowserError::WebSocket(
                    "WebSocket handshake missing required Upgrade/Connection headers".into(),
                ));
            }
            if accept_value.as_deref() != Some(expected_accept.as_str()) {
                return Err(BrowserError::WebSocket(format!(
                    "Invalid Sec-WebSocket-Accept header: expected '{expected_accept}', got {:?}",
                    accept_value
                )));
            }

            // Preserve any extra bytes received immediately after the HTTP 101 headers.
            buf.advance(parsed_len);

            let (read_half, write_half) = stream.into_split();
            Ok(Self {
                reader: WsReader {
                    read_half,
                    buf,
                    fragmented: None,
                },
                writer: WsWriter { write_half },
            })
        })
        .await
        .map_err(|_| BrowserError::Timeout {
            context: format!("WebSocket connect to {ws_url}"),
            timeout_ms: timeout.as_millis() as u64,
        })?
    }

    /// Split into independent reader and writer halves for full-duplex multiplexed I/O.
    pub fn into_split(self) -> (WsReader, WsWriter) {
        (self.reader, self.writer)
    }

    /// Send a masked text frame.
    pub async fn send_text(&mut self, text: &str) -> BrowserResult<()> {
        self.writer.send_text(text).await
    }

    /// Send a masked binary frame.
    pub async fn send_binary(&mut self, data: &[u8]) -> BrowserResult<()> {
        self.writer.send_binary(data).await
    }

    /// Send a masked close frame.
    pub async fn close(&mut self) -> BrowserResult<()> {
        self.writer.send_close(Some(1000), "").await
    }

    /// Read the next complete text or binary message, automatically replying to Pings with Pongs
    /// and echoing Close frames. Returns `Ok(None)` when the peer closes cleanly.
    pub async fn next_message(&mut self) -> BrowserResult<Option<WsMessage>> {
        loop {
            match self.reader.read_event().await? {
                Some(WsIncoming::Text(text)) => return Ok(Some(WsMessage::Text(text))),
                Some(WsIncoming::Binary(bin)) => return Ok(Some(WsMessage::Binary(bin))),
                Some(WsIncoming::Ping(payload)) => {
                    self.writer.send_pong(&payload).await?;
                }
                Some(WsIncoming::Pong(_)) => {}
                Some(WsIncoming::Close(code, _reason)) => {
                    let _ = self.writer.send_close(code.or(Some(1000)), "").await;
                    return Ok(None);
                }
                None => return Ok(None),
            }
        }
    }
}

/// Read half of a split [`WsStream`], supporting fragmented frame reassembly and interleaved control frames.
pub struct WsReader {
    read_half: OwnedReadHalf,
    buf: BytesMut,
    fragmented: Option<(u8, Vec<u8>)>,
}

impl WsReader {
    /// Read the next complete WebSocket message or control frame event.
    ///
    /// Fragmented data messages are reassembled across continuation frames; control frames
    /// (`Ping`, `Pong`, `Close`) interleaved between fragments are returned immediately without
    /// disturbing the in-progress fragment buffer.
    pub async fn read_event(&mut self) -> BrowserResult<Option<WsIncoming>> {
        loop {
            let Some(frame) = self.read_raw_frame().await? else {
                return Ok(None);
            };

            match frame.opcode {
                OPCODE_PING => {
                    return Ok(Some(WsIncoming::Ping(frame.payload)));
                }
                OPCODE_PONG => {
                    return Ok(Some(WsIncoming::Pong(frame.payload)));
                }
                OPCODE_CLOSE => {
                    let (code, reason) = if frame.payload.len() >= 2 {
                        let code = u16::from_be_bytes([frame.payload[0], frame.payload[1]]);
                        let reason = String::from_utf8_lossy(&frame.payload[2..]).to_string();
                        (Some(code), reason)
                    } else {
                        (None, String::new())
                    };
                    return Ok(Some(WsIncoming::Close(code, reason)));
                }
                OPCODE_TEXT | OPCODE_BINARY => {
                    if self.fragmented.is_some() {
                        return Err(BrowserError::WebSocket(
                            "Received new data frame while fragmented message was still open"
                                .into(),
                        ));
                    }
                    if frame.fin {
                        return finish_data_message(frame.opcode, frame.payload).map(Some);
                    }
                    self.fragmented = Some((frame.opcode, frame.payload));
                }
                OPCODE_CONTINUATION => {
                    let Some((initial_opcode, mut acc)) = self.fragmented.take() else {
                        return Err(BrowserError::WebSocket(
                            "Received unexpected continuation frame with no active fragmented message"
                                .into(),
                        ));
                    };
                    if acc.len() + frame.payload.len() > MAX_FRAME_PAYLOAD_BYTES {
                        return Err(BrowserError::WebSocket(format!(
                            "Reassembled WebSocket message exceeds limit of {MAX_FRAME_PAYLOAD_BYTES} bytes"
                        )));
                    }
                    acc.extend_from_slice(&frame.payload);
                    if frame.fin {
                        return finish_data_message(initial_opcode, acc).map(Some);
                    }
                    self.fragmented = Some((initial_opcode, acc));
                }
                other => {
                    return Err(BrowserError::WebSocket(format!(
                        "Unsupported WebSocket opcode: 0x{other:x}"
                    )));
                }
            }
        }
    }

    async fn read_raw_frame(&mut self) -> BrowserResult<Option<RawFrame>> {
        let header = match self.read_exact_opt(2).await? {
            Some(bytes) => bytes,
            None => return Ok(None),
        };

        let b0 = header[0];
        let b1 = header[1];
        let fin = (b0 & 0x80) != 0;
        let rsv = b0 & 0x70;
        let opcode = b0 & 0x0F;
        let masked = (b1 & 0x80) != 0;
        let len7 = (b1 & 0x7F) as u64;

        if rsv != 0 {
            return Err(BrowserError::WebSocket(format!(
                "Non-zero WebSocket RSV bits: 0x{rsv:x}"
            )));
        }

        let is_control = (opcode & 0x08) != 0;
        if is_control && !fin {
            return Err(BrowserError::WebSocket(
                "Control frames must not be fragmented".into(),
            ));
        }

        let payload_len: usize = match len7 {
            0..=125 => len7 as usize,
            126 => {
                let ext = self.read_exact(2).await?;
                u16::from_be_bytes([ext[0], ext[1]]) as usize
            }
            127 => {
                let ext = self.read_exact(8).await?;
                let len64 = u64::from_be_bytes([
                    ext[0], ext[1], ext[2], ext[3], ext[4], ext[5], ext[6], ext[7],
                ]);
                if (len64 & (1u64 << 63)) != 0 {
                    return Err(BrowserError::WebSocket(
                        "Invalid 64-bit WebSocket payload length with MSB set".into(),
                    ));
                }
                usize::try_from(len64).map_err(|_| {
                    BrowserError::WebSocket("WebSocket payload length exceeds usize".into())
                })?
            }
            _ => unreachable!(),
        };

        if is_control && payload_len > 125 {
            return Err(BrowserError::WebSocket(
                "Control frame payload exceeds 125 bytes".into(),
            ));
        }
        if payload_len > MAX_FRAME_PAYLOAD_BYTES {
            return Err(BrowserError::WebSocket(format!(
                "WebSocket frame payload ({payload_len} bytes) exceeds limit ({MAX_FRAME_PAYLOAD_BYTES} bytes)"
            )));
        }

        let mask = if masked {
            let m = self.read_exact(4).await?;
            Some([m[0], m[1], m[2], m[3]])
        } else {
            None
        };

        let mut payload = if payload_len == 0 {
            Vec::new()
        } else {
            self.read_exact(payload_len).await?
        };

        if let Some(m) = mask {
            for (i, byte) in payload.iter_mut().enumerate() {
                *byte ^= m[i & 3];
            }
        }

        Ok(Some(RawFrame {
            fin,
            opcode,
            payload,
        }))
    }

    async fn read_exact_opt(&mut self, n: usize) -> BrowserResult<Option<Vec<u8>>> {
        if self.buf.is_empty() {
            let read = self.fill_buf().await?;
            if read == 0 {
                return Ok(None);
            }
        }
        self.read_exact(n).await.map(Some)
    }

    async fn read_exact(&mut self, n: usize) -> BrowserResult<Vec<u8>> {
        while self.buf.len() < n {
            let read = self.fill_buf().await?;
            if read == 0 {
                return Err(BrowserError::WebSocket(
                    "Unexpected EOF while reading WebSocket frame".into(),
                ));
            }
        }
        Ok(self.buf.split_to(n).to_vec())
    }

    async fn fill_buf(&mut self) -> BrowserResult<usize> {
        let mut tmp = [0u8; 8192];
        let n = self
            .read_half
            .read(&mut tmp)
            .await
            .map_err(|err| BrowserError::WebSocket(format!("WebSocket read error: {err}")))?;
        if n > 0 {
            self.buf.extend_from_slice(&tmp[..n]);
        }
        Ok(n)
    }
}

struct RawFrame {
    fin: bool,
    opcode: u8,
    payload: Vec<u8>,
}

fn finish_data_message(opcode: u8, payload: Vec<u8>) -> BrowserResult<WsIncoming> {
    match opcode {
        OPCODE_TEXT => {
            let text = String::from_utf8(payload).map_err(|err| {
                BrowserError::WebSocket(format!("Invalid UTF-8 in text frame: {err}"))
            })?;
            Ok(WsIncoming::Text(text))
        }
        OPCODE_BINARY => Ok(WsIncoming::Binary(payload)),
        other => Err(BrowserError::WebSocket(format!(
            "Unexpected data opcode 0x{other:x}"
        ))),
    }
}

/// Write half of a split [`WsStream`], encoding all client frames with RFC 6455 masking.
pub struct WsWriter {
    write_half: OwnedWriteHalf,
}

impl WsWriter {
    /// Send a masked text frame.
    pub async fn send_text(&mut self, text: &str) -> BrowserResult<()> {
        self.send_frame(OPCODE_TEXT, text.as_bytes()).await
    }

    /// Send a masked binary frame.
    pub async fn send_binary(&mut self, data: &[u8]) -> BrowserResult<()> {
        self.send_frame(OPCODE_BINARY, data).await
    }

    /// Send a masked Ping frame.
    pub async fn send_ping(&mut self, payload: &[u8]) -> BrowserResult<()> {
        self.send_frame(OPCODE_PING, payload).await
    }

    /// Send a masked Pong frame.
    pub async fn send_pong(&mut self, payload: &[u8]) -> BrowserResult<()> {
        self.send_frame(OPCODE_PONG, payload).await
    }

    /// Send a masked Close frame.
    pub async fn send_close(&mut self, code: Option<u16>, reason: &str) -> BrowserResult<()> {
        let mut payload = Vec::new();
        if let Some(c) = code {
            payload.extend_from_slice(&c.to_be_bytes());
            let max_reason = 123usize.min(reason.len());
            let mut end = max_reason;
            while end > 0 && !reason.is_char_boundary(end) {
                end -= 1;
            }
            payload.extend_from_slice(&reason.as_bytes()[..end]);
        }
        self.send_frame(OPCODE_CLOSE, &payload).await
    }

    async fn send_frame(&mut self, opcode: u8, payload: &[u8]) -> BrowserResult<()> {
        let is_control = (opcode & 0x08) != 0;
        if is_control && payload.len() > 125 {
            return Err(BrowserError::WebSocket(
                "Control frame payload exceeds 125 bytes".into(),
            ));
        }
        if payload.len() > MAX_FRAME_PAYLOAD_BYTES {
            return Err(BrowserError::WebSocket(format!(
                "Outgoing WebSocket payload ({} bytes) exceeds limit ({MAX_FRAME_PAYLOAD_BYTES} bytes)",
                payload.len()
            )));
        }

        let mask_bytes = Uuid::new_v4().into_bytes();
        let mask = [mask_bytes[0], mask_bytes[1], mask_bytes[2], mask_bytes[3]];
        let encoded = encode_client_frame(opcode, payload, mask);

        self.write_half
            .write_all(&encoded)
            .await
            .map_err(|err| BrowserError::WebSocket(format!("WebSocket write error: {err}")))?;
        self.write_half
            .flush()
            .await
            .map_err(|err| BrowserError::WebSocket(format!("WebSocket flush error: {err}")))?;
        Ok(())
    }
}

/// Encode a single masked client-to-server RFC 6455 frame.
pub(crate) fn encode_client_frame(opcode: u8, payload: &[u8], mask: [u8; 4]) -> BytesMut {
    let mut frame = BytesMut::with_capacity(14 + payload.len());
    frame.put_u8(0x80 | (opcode & 0x0F));
    match payload.len() {
        0..=125 => frame.put_u8(0x80 | (payload.len() as u8)),
        126..=65535 => {
            frame.put_u8(0x80 | 126);
            frame.put_u16(payload.len() as u16);
        }
        _ => {
            frame.put_u8(0x80 | 127);
            frame.put_u64(payload.len() as u64);
        }
    }
    frame.put_slice(&mask);
    for (i, &b) in payload.iter().enumerate() {
        frame.put_u8(b ^ mask[i & 3]);
    }
    frame
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    fn to_hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn sha1_matches_fips_180_4_vectors() {
        assert_eq!(
            to_hex(&sha1(b"")),
            "da39a3ee5e6b4b0d3255bfef95601890afd80709"
        );
        assert_eq!(
            to_hex(&sha1(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            to_hex(&sha1(
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
            )),
            "84983e441c3bd26ebaae4aa1f95129e5e54670f1"
        );
    }

    #[test]
    fn websocket_accept_matches_rfc_6455_vector() {
        assert_eq!(
            compute_websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[tokio::test]
    async fn http_get_json_handles_content_length_and_chunked() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            // Request 1: Content-Length with keep-alive socket (never closed by server, like Chrome DevTools!)
            let (mut s1, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = s1.read(&mut req_buf).await.unwrap();
            let body1 = r#"{"Browser":"Chrome/131.0","webSocketDebuggerUrl":"ws://127.0.0.1:9222/devtools/browser/abc"}"#;
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body1.len(),
                body1
            );
            s1.write_all(resp1.as_bytes()).await.unwrap();

            // Request 2: Chunked with keep-alive socket
            let (mut s2, _) = listener.accept().await.unwrap();
            let _ = s2.read(&mut req_buf).await.unwrap();
            let resp2 = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"ok\":t\r\n4\r\nrue}\r\n0\r\n\r\n";
            s2.write_all(resp2.as_bytes()).await.unwrap();

            // Hold both sockets open until client finishes reading so any EOF-wait bug would time out.
            let _ = s1.read(&mut req_buf).await;
            let _ = s2.read(&mut req_buf).await;
        });

        let v1 = http_get_json("127.0.0.1", port, "/json/version", Duration::from_secs(2))
            .await
            .unwrap();
        assert_eq!(
            v1["webSocketDebuggerUrl"].as_str(),
            Some("ws://127.0.0.1:9222/devtools/browser/abc")
        );

        let v2 = http_get_json("127.0.0.1", port, "/json/list", Duration::from_secs(2))
            .await
            .unwrap();
        assert_eq!(v2["ok"].as_bool(), Some(true));

        server.await.unwrap();
    }

    fn build_server_frame(fin: bool, opcode: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.push((if fin { 0x80 } else { 0x00 }) | (opcode & 0x0F));
        match payload.len() {
            0..=125 => out.push(payload.len() as u8),
            126..=65535 => {
                out.push(126);
                out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
            }
            _ => {
                out.push(127);
                out.extend_from_slice(&(payload.len() as u64).to_be_bytes());
            }
        }
        out.extend_from_slice(payload);
        out
    }

    async fn read_masked_client_frame(sock: &mut TcpStream) -> (u8, Vec<u8>) {
        let mut hdr = [0u8; 2];
        sock.read_exact(&mut hdr).await.unwrap();
        let opcode = hdr[0] & 0x0F;
        assert_ne!(hdr[1] & 0x80, 0, "client frame must be masked");
        let len7 = (hdr[1] & 0x7F) as usize;
        let len = match len7 {
            0..=125 => len7,
            126 => {
                let mut b = [0u8; 2];
                sock.read_exact(&mut b).await.unwrap();
                u16::from_be_bytes(b) as usize
            }
            127 => {
                let mut b = [0u8; 8];
                sock.read_exact(&mut b).await.unwrap();
                u64::from_be_bytes(b) as usize
            }
            _ => unreachable!(),
        };
        let mut mask = [0u8; 4];
        sock.read_exact(&mut mask).await.unwrap();
        let mut payload = vec![0u8; len];
        sock.read_exact(&mut payload).await.unwrap();
        for (i, b) in payload.iter_mut().enumerate() {
            *b ^= mask[i & 3];
        }
        (opcode, payload)
    }

    #[tokio::test]
    async fn ws_handshake_fragmentation_ping_pong_and_large_payload_roundtrip() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 1024];
            loop {
                let n = sock.read(&mut tmp).await.unwrap();
                req_buf.extend_from_slice(&tmp[..n]);
                if find_header_end(&req_buf).is_some() {
                    break;
                }
            }

            let req_str = std::str::from_utf8(&req_buf).unwrap();
            let key = req_str
                .split("\r\n")
                .skip(1)
                .filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.trim().eq_ignore_ascii_case("sec-websocket-key"))
                .map(|(_, val)| val.trim().to_string())
                .unwrap();
            let accept = compute_websocket_accept(&key);

            // Send 101 response PLUS first fragment in the exact same write to test leftover-buffer handling!
            let mut resp = format!(
                "HTTP/1.1 101 Switching Protocols\r\n\
                 Upgrade: websocket\r\n\
                 Connection: Upgrade\r\n\
                 Sec-WebSocket-Accept: {accept}\r\n\r\n"
            )
            .into_bytes();
            // Fragment 1 of a text message
            resp.extend_from_slice(&build_server_frame(false, OPCODE_TEXT, b"Hello, "));
            // Interleaved Ping right in the middle of fragmentation!
            resp.extend_from_slice(&build_server_frame(true, OPCODE_PING, b"hb"));
            // Fragment 2 completing the text message
            resp.extend_from_slice(&build_server_frame(
                true,
                OPCODE_CONTINUATION,
                "世界!".as_bytes(),
            ));
            sock.write_all(&resp).await.unwrap();

            // Expect automatic Pong from client
            let (op, pong_payload) = read_masked_client_frame(&mut sock).await;
            assert_eq!(op, OPCODE_PONG);
            assert_eq!(pong_payload, b"hb");

            // Expect client's large text message (> 65536 bytes -> 64-bit extended length)
            let (op2, client_msg) = read_masked_client_frame(&mut sock).await;
            assert_eq!(op2, OPCODE_TEXT);
            assert_eq!(client_msg.len(), 70_000);

            // Echo it back as unmasked 64-bit server frame and then Close
            sock.write_all(&build_server_frame(true, OPCODE_TEXT, &client_msg))
                .await
                .unwrap();
            sock.write_all(&build_server_frame(true, OPCODE_CLOSE, &1000u16.to_be_bytes()))
                .await
                .unwrap();
        });

        let mut ws = WsStream::connect(
            &format!("ws://127.0.0.1:{port}/devtools/browser/test"),
            Duration::from_secs(3),
        )
        .await
        .unwrap();

        let msg1 = ws.next_message().await.unwrap().unwrap();
        assert_eq!(msg1, WsMessage::Text("Hello, 世界!".to_string()));

        let large = "A".repeat(70_000);
        ws.send_text(&large).await.unwrap();

        let msg2 = ws.next_message().await.unwrap().unwrap();
        assert_eq!(msg2, WsMessage::Text(large));

        let closed = ws.next_message().await.unwrap();
        assert_eq!(closed, None);

        server.await.unwrap();
    }

    #[tokio::test]
    async fn ws_handshake_rejects_bad_accept_key() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await.unwrap();
            let resp = "HTTP/1.1 101 Switching Protocols\r\n\
                        Upgrade: websocket\r\n\
                        Connection: Upgrade\r\n\
                        Sec-WebSocket-Accept: invalid-accept-value==\r\n\r\n";
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let err = WsStream::connect(
            &format!("ws://127.0.0.1:{port}/devtools/browser/bad"),
            Duration::from_secs(2),
        )
        .await
        .err()
        .expect("expected handshake failure for bad Sec-WebSocket-Accept");
        assert!(matches!(err, BrowserError::WebSocket(_)));

        server.await.unwrap();
    }
}
