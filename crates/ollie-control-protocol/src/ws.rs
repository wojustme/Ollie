//! Minimal, audited RFC 6455 WebSocket binary transport shared between Desktop (`ollie-control`)
//! and Mobile (`src-mobile`), paired directly with `NoiseTransport` AEAD framing.

use crate::noise::{NoiseError, NoiseTransport, MAX_FRAME_PLAINTEXT_BYTES};
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use ring::digest::{Context, SHA1_FOR_LEGACY_USE_ONLY};
use ring::rand::{SecureRandom, SystemRandom};
use serde::de::DeserializeOwned;
use serde::Serialize;
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HTTP_HEADER_BYTES: usize = 8 * 1024;
/// Extra headroom for chunk headers and AEAD tags above plaintext cap.
const MAX_WS_BINARY_BYTES: usize = MAX_FRAME_PLAINTEXT_BYTES + 256 * 1024;

#[derive(Debug, Error)]
pub enum WsError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("WebSocket protocol error: {0}")]
    Protocol(String),
    #[error("Noise crypto error: {0}")]
    Noise(#[from] NoiseError),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("connection closed")]
    Closed,
}

fn ws_accept_key(client_key: &str) -> String {
    let mut ctx = Context::new(&SHA1_FOR_LEGACY_USE_ONLY);
    ctx.update(client_key.trim().as_bytes());
    ctx.update(WS_GUID.as_bytes());
    STANDARD.encode(ctx.finish().as_ref())
}

async fn read_http_headers<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> Result<(String, Vec<u8>), WsError> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let mut search_from = 0usize;
    loop {
        let remaining = MAX_HTTP_HEADER_BYTES.saturating_sub(buf.len());
        if remaining == 0 {
            return Err(WsError::Protocol("HTTP upgrade headers exceeded 8 KiB".into()));
        }
        let max_read = chunk.len().min(remaining);
        let n = match stream.read(&mut chunk[..max_read]).await {
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(WsError::Io(e)),
        };
        if n == 0 {
            return Err(WsError::Closed);
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf[search_from..].windows(4).position(|w| w == b"\r\n\r\n") {
            let end = search_from + pos + 4;
            let leftover = buf.split_off(end);
            let headers = String::from_utf8(buf)
                .map_err(|_| WsError::Protocol("non-UTF8 HTTP upgrade headers".into()))?;
            return Ok((headers, leftover));
        }
        search_from = buf.len().saturating_sub(3);
    }
}

/// Perform server-side RFC 6455 HTTP/1.1 WebSocket upgrade.
pub async fn accept_ws<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
) -> Result<WsStream<S>, WsError> {
    let (headers, leftover) = read_http_headers(&mut stream).await?;
    let mut lines = headers.lines();
    let request_line = lines
        .next()
        .ok_or_else(|| WsError::Protocol("missing HTTP request line".into()))?;
    let mut parts = request_line.split_ascii_whitespace();
    let method = parts.next();
    let path = parts.next();
    let version = parts.next();
    if method != Some("GET")
        || path != Some("/ollie-control")
        || version != Some("HTTP/1.1")
        || parts.next().is_some()
    {
        return Err(WsError::Protocol(
            "WebSocket upgrade requires GET /ollie-control HTTP/1.1".into(),
        ));
    }

    let mut ws_key: Option<String> = None;
    let mut ws_version_ok = false;
    let mut has_upgrade = false;
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            let name_l = name.trim().to_ascii_lowercase();
            let val_t = val.trim();
            if name_l == "sec-websocket-key" && !val_t.is_empty() {
                ws_key = Some(val_t.to_owned());
            } else if name_l == "sec-websocket-version" && val_t == "13" {
                ws_version_ok = true;
            } else if name_l == "upgrade" && val_t.eq_ignore_ascii_case("websocket") {
                has_upgrade = true;
            } else if name_l == "origin" && !val_t.is_empty() {
                return Err(WsError::Protocol(
                    "cross-origin WebSocket connections are rejected".into(),
                ));
            }
        }
    }
    let key = ws_key.ok_or_else(|| WsError::Protocol("missing Sec-WebSocket-Key".into()))?;
    if !ws_version_ok {
        return Err(WsError::Protocol(
            "missing or unsupported Sec-WebSocket-Version (expected 13)".into(),
        ));
    }
    if !has_upgrade {
        return Err(WsError::Protocol("missing Upgrade: websocket header".into()));
    }

    let accept = ws_accept_key(&key);
    let response = format!(
        "HTTP/1.1 101 Switching Protocols\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Accept: {accept}\r\n\r\n"
    );
    stream.write_all(response.as_bytes()).await?;
    stream.flush().await?;
    Ok(WsStream {
        stream,
        is_client: false,
        read_buf: leftover,
        assembled: Vec::new(),
        reading_fragments: false,
        pending_pong: None,
    })
}

/// Perform client-side RFC 6455 HTTP/1.1 WebSocket upgrade on an established stream.
pub async fn connect_ws<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    host_header: &str,
) -> Result<WsStream<S>, WsError> {
    let mut nonce = [0u8; 16];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| WsError::Protocol("CSPRNG failure".into()))?;
    let client_key = STANDARD.encode(nonce);
    let expected_accept = ws_accept_key(&client_key);

    let req = format!(
        "GET /ollie-control HTTP/1.1\r\n\
         Host: {host_header}\r\n\
         Upgrade: websocket\r\n\
         Connection: Upgrade\r\n\
         Sec-WebSocket-Key: {client_key}\r\n\
         Sec-WebSocket-Version: 13\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).await?;
    stream.flush().await?;

    let (headers, leftover) = read_http_headers(&mut stream).await?;
    let mut lines = headers.lines();
    let status = lines
        .next()
        .ok_or_else(|| WsError::Protocol("missing HTTP status line".into()))?;
    if !status.contains(" 101 ") {
        return Err(WsError::Protocol(format!("unexpected HTTP status: {status}")));
    }
    let mut accept_ok = false;
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("sec-websocket-accept")
                && val.trim() == expected_accept
            {
                accept_ok = true;
            }
        }
    }
    if !accept_ok {
        return Err(WsError::Protocol("invalid Sec-WebSocket-Accept".into()));
    }
    Ok(WsStream {
        stream,
        is_client: true,
        read_buf: leftover,
        assembled: Vec::new(),
        reading_fragments: false,
        pending_pong: None,
    })
}

/// Framed RFC 6455 binary WebSocket stream with cancel-safe buffered reads and
/// single-write coalesced frames for low-latency token streaming.
pub struct WsStream<S> {
    stream: S,
    is_client: bool,
    read_buf: Vec<u8>,
    assembled: Vec<u8>,
    reading_fragments: bool,
    pending_pong: Option<Vec<u8>>,
}

impl<S: AsyncRead + AsyncWrite + Unpin> WsStream<S> {
    pub async fn write_binary(&mut self, payload: &[u8]) -> Result<(), WsError> {
        if let Some(pong_data) = self.pending_pong.take() {
            let _ = self.write_frame(0x0A, &pong_data).await;
        }
        self.write_frame(0x02, payload).await
    }

    pub async fn write_close(&mut self) -> Result<(), WsError> {
        self.write_frame(0x08, &[]).await
    }

    pub async fn flush_pending_pong(&mut self) -> Result<(), WsError> {
        if let Some(pong_data) = self.pending_pong.take() {
            self.write_frame(0x0A, &pong_data).await?;
        }
        Ok(())
    }

    async fn write_frame(&mut self, opcode: u8, payload: &[u8]) -> Result<(), WsError> {
        if payload.len() > MAX_WS_BINARY_BYTES {
            return Err(WsError::Protocol("frame exceeds maximum size".into()));
        }
        let len = payload.len();
        let header_cap = 2 + if len <= 125 {
            0
        } else if len <= 65_535 {
            2
        } else {
            8
        } + if self.is_client { 4 } else { 0 };

        // Coalesce WebSocket header + payload into one contiguous write so each streaming
        // delta goes out in a single TCP segment without header/payload fragmentation.
        let mut frame = Vec::with_capacity(header_cap + len);
        frame.push(0x80 | (opcode & 0x0F));
        let mask_bit: u8 = if self.is_client { 0x80 } else { 0x00 };
        if len <= 125 {
            frame.push(mask_bit | (len as u8));
        } else if len <= 65_535 {
            frame.push(mask_bit | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(mask_bit | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }

        if self.is_client {
            let mut mask = [0u8; 4];
            SystemRandom::new()
                .fill(&mut mask)
                .map_err(|_| WsError::Protocol("CSPRNG failure".into()))?;
            frame.extend_from_slice(&mask);
            let start = frame.len();
            frame.extend_from_slice(payload);
            for (i, b) in frame[start..].iter_mut().enumerate() {
                *b ^= mask[i & 3];
            }
        } else {
            frame.extend_from_slice(payload);
        }

        self.stream.write_all(&frame).await?;
        self.stream.flush().await?;
        Ok(())
    }

    fn try_parse_frame(
        &mut self,
        max_bytes: usize,
    ) -> Result<Option<(bool, u8, Vec<u8>)>, WsError> {
        if self.read_buf.len() < 2 {
            return Ok(None);
        }
        let fin = (self.read_buf[0] & 0x80) != 0;
        let opcode = self.read_buf[0] & 0x0F;
        let masked = (self.read_buf[1] & 0x80) != 0;
        let len_code = self.read_buf[1] & 0x7F;

        // RFC 6455: server MUST require masking from clients; client expects unmasked from server.
        if !self.is_client && !masked {
            return Err(WsError::Protocol("client frame must be masked".into()));
        }
        if self.is_client && masked {
            return Err(WsError::Protocol("server frame must not be masked".into()));
        }

        // RFC 6455 Section 5.5: control frames MUST NOT be fragmented and MUST have payload <= 125.
        let is_control = (opcode & 0x08) != 0;
        if is_control && !fin {
            return Err(WsError::Protocol(
                "control frame must not be fragmented".into(),
            ));
        }

        let mut offset = 2usize;
        let payload_len: usize = match len_code {
            0..=125 => len_code as usize,
            126 => {
                if is_control {
                    return Err(WsError::Protocol(
                        "control frame payload exceeds 125 bytes".into(),
                    ));
                }
                if self.read_buf.len() < offset + 2 {
                    return Ok(None);
                }
                let val = u16::from_be_bytes([self.read_buf[offset], self.read_buf[offset + 1]])
                    as usize;
                offset += 2;
                val
            }
            127 => {
                if is_control {
                    return Err(WsError::Protocol(
                        "control frame payload exceeds 125 bytes".into(),
                    ));
                }
                if self.read_buf.len() < offset + 8 {
                    return Ok(None);
                }
                let mut b = [0u8; 8];
                b.copy_from_slice(&self.read_buf[offset..offset + 8]);
                offset += 8;
                usize::try_from(u64::from_be_bytes(b))
                    .map_err(|_| WsError::Protocol("frame length overflow".into()))?
            }
            _ => unreachable!(),
        };

        if !is_control && self.assembled.len().saturating_add(payload_len) > max_bytes {
            return Err(WsError::Protocol(
                "incoming WebSocket message too large".into(),
            ));
        }

        let mask = if masked {
            if self.read_buf.len() < offset + 4 {
                return Ok(None);
            }
            let m = [
                self.read_buf[offset],
                self.read_buf[offset + 1],
                self.read_buf[offset + 2],
                self.read_buf[offset + 3],
            ];
            offset += 4;
            Some(m)
        } else {
            None
        };

        let total_len = offset
            .checked_add(payload_len)
            .ok_or_else(|| WsError::Protocol("frame length overflow".into()))?;
        if self.read_buf.len() < total_len {
            return Ok(None);
        }

        let mut data = self.read_buf[offset..total_len].to_vec();
        if let Some(m) = mask {
            for (i, b) in data.iter_mut().enumerate() {
                *b ^= m[i & 3];
            }
        }
        self.read_buf.drain(..total_len);
        if self.read_buf.is_empty() && self.read_buf.capacity() > 65_536 {
            self.read_buf.shrink_to(4096);
        }
        Ok(Some((fin, opcode, data)))
    }

    /// Read the next complete binary WebSocket message with an explicit maximum byte cap
    /// (used for tight pre-auth Noise handshake limits).
    ///
    /// **Cancel-safe**: the only `.await` point is a single `AsyncReadExt::read` into a local
    /// buffer whose bytes are immediately appended to `self.read_buf`. Dropping this future inside
    /// `tokio::select!` never discards partially read frame bytes or corrupts the stream.
    pub async fn read_binary_limited(&mut self, max_bytes: usize) -> Result<Vec<u8>, WsError> {
        let limit = max_bytes.min(MAX_WS_BINARY_BYTES);
        loop {
            while let Some((fin, opcode, data)) = self.try_parse_frame(limit)? {
                match opcode {
                    0x08 => return Err(WsError::Closed),
                    0x09 => {
                        // Queue Pong for the next write so `read_binary` stays strictly cancel-safe.
                        self.pending_pong = Some(data);
                    }
                    0x0A => {} // Pong -> ignore
                    0x02 => {
                        if self.reading_fragments {
                            return Err(WsError::Protocol(
                                "unexpected new binary frame mid-fragment".into(),
                            ));
                        }
                        self.assembled = data;
                        if fin {
                            return Ok(std::mem::take(&mut self.assembled));
                        }
                        self.reading_fragments = true;
                    }
                    0x00 => {
                        if !self.reading_fragments {
                            return Err(WsError::Protocol("unexpected continuation frame".into()));
                        }
                        self.assembled.extend_from_slice(&data);
                        if fin {
                            self.reading_fragments = false;
                            return Ok(std::mem::take(&mut self.assembled));
                        }
                    }
                    other => {
                        return Err(WsError::Protocol(format!(
                            "unsupported WebSocket opcode 0x{other:02X}"
                        )));
                    }
                }
            }

            let mut chunk = [0u8; 8192];
            let n = match self.stream.read(&mut chunk).await {
                Ok(n) => n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(WsError::Io(e)),
            };
            if n == 0 {
                return Err(WsError::Closed);
            }
            self.read_buf.extend_from_slice(&chunk[..n]);
        }
    }

    /// Read the next complete binary WebSocket message, transparently handling Ping/Pong/Close.
    pub async fn read_binary(&mut self) -> Result<Vec<u8>, WsError> {
        self.read_binary_limited(MAX_WS_BINARY_BYTES).await
    }
}

/// Encrypted WebSocket session wrapping `WsStream` + `NoiseTransport`.
pub struct EncryptedWsStream<S> {
    pub ws: WsStream<S>,
    pub noise: NoiseTransport,
}

impl<S: AsyncRead + AsyncWrite + Unpin> EncryptedWsStream<S> {
    pub async fn send_json<T: Serialize>(&mut self, msg: &T) -> Result<(), WsError> {
        let plain = serde_json::to_vec(msg)?;
        let cipher = self.noise.encrypt_frame(&plain)?;
        self.ws.write_binary(&cipher).await
    }

    pub async fn recv_json<T: DeserializeOwned>(&mut self) -> Result<T, WsError> {
        let cipher = self.ws.read_binary().await?;
        let plain = self.noise.decrypt_frame(&cipher)?;
        Ok(serde_json::from_slice(&plain)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::StaticKeypair;
    use crate::noise::{NoiseInitiator, NoiseResponder};
    use crate::protocol::WireFrame;
    use tokio::net::{TcpListener, TcpStream};

    #[tokio::test]
    async fn encrypted_ws_round_trips_wire_frames_over_loopback() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host = StaticKeypair::generate().unwrap();
        let phone = StaticKeypair::generate().unwrap();
        let host_clone = host.clone();

        let server = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut ws = accept_ws(sock).await.unwrap();
            let msg1 = ws.read_binary().await.unwrap();
            let accepted = NoiseResponder::new(&host_clone)
                .unwrap()
                .accept(&msg1, b"ok")
                .unwrap();
            ws.write_binary(&accepted.reply_msg).await.unwrap();
            let mut enc = EncryptedWsStream {
                ws,
                noise: accepted.transport,
            };
            let frame: WireFrame = enc.recv_json().await.unwrap();
            match frame {
                WireFrame::Ping { ts_ms } => {
                    enc.send_json(&WireFrame::Pong { ts_ms }).await.unwrap();
                }
                other => panic!("unexpected frame: {other:?}"),
            }
        });

        let sock = TcpStream::connect(addr).await.unwrap();
        let mut ws = connect_ws(sock, &addr.to_string()).await.unwrap();
        let mut init = NoiseInitiator::new(&phone, host.public_key).unwrap();
        let msg1 = init.write_initial(b"hi").unwrap();
        ws.write_binary(&msg1).await.unwrap();
        let msg2 = ws.read_binary().await.unwrap();
        let (transport, _) = init.finish(&msg2).unwrap();
        let mut enc = EncryptedWsStream {
            ws,
            noise: transport,
        };
        enc.send_json(&WireFrame::Ping { ts_ms: 12345 }).await.unwrap();
        match enc.recv_json::<WireFrame>().await.unwrap() {
            WireFrame::Pong { ts_ms } => assert_eq!(ts_ms, 12345),
            other => panic!("unexpected reply: {other:?}"),
        }
        server.await.unwrap();
    }

    #[tokio::test]
    async fn recv_json_is_cancel_safe_under_concurrent_select_writes() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host = StaticKeypair::generate().unwrap();
        let phone = StaticKeypair::generate().unwrap();
        let host_clone = host.clone();

        const COUNT: i64 = 120;

        let server = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let _ = sock.set_nodelay(true);
            let mut ws = accept_ws(sock).await.unwrap();
            let msg1 = ws.read_binary().await.unwrap();
            let accepted = NoiseResponder::new(&host_clone)
                .unwrap()
                .accept(&msg1, b"ok")
                .unwrap();
            ws.write_binary(&accepted.reply_msg).await.unwrap();
            let mut enc = EncryptedWsStream {
                ws,
                noise: accepted.transport,
            };

            let (tx, mut rx) = tokio::sync::mpsc::channel::<WireFrame>(256);
            for i in 0..COUNT {
                tx.send(WireFrame::Pong { ts_ms: i }).await.unwrap();
            }
            drop(tx);

            let mut received_pings = 0i64;
            let mut outbound_open = true;
            while received_pings < COUNT || outbound_open {
                tokio::select! {
                    maybe_frame = rx.recv(), if outbound_open => {
                        match maybe_frame {
                            Some(frame) => enc.send_json(&frame).await.unwrap(),
                            None => outbound_open = false,
                        }
                    }
                    incoming = enc.recv_json::<WireFrame>(), if received_pings < COUNT => {
                        match incoming.unwrap() {
                            WireFrame::Ping { ts_ms } => {
                                assert_eq!(ts_ms, received_pings);
                                received_pings += 1;
                            }
                            other => panic!("unexpected frame on server: {other:?}"),
                        }
                    }
                }
            }
        });

        let sock = TcpStream::connect(addr).await.unwrap();
        let _ = sock.set_nodelay(true);
        let mut ws = connect_ws(sock, &addr.to_string()).await.unwrap();
        let mut init = NoiseInitiator::new(&phone, host.public_key).unwrap();
        let msg1 = init.write_initial(b"hi").unwrap();
        ws.write_binary(&msg1).await.unwrap();
        let msg2 = ws.read_binary().await.unwrap();
        let (transport, _) = init.finish(&msg2).unwrap();
        let mut enc = EncryptedWsStream {
            ws,
            noise: transport,
        };

        let (tx, mut rx) = tokio::sync::mpsc::channel::<WireFrame>(256);
        for i in 0..COUNT {
            tx.send(WireFrame::Ping { ts_ms: i }).await.unwrap();
        }
        drop(tx);

        let mut received_pongs = 0i64;
        let mut outbound_open = true;
        while received_pongs < COUNT || outbound_open {
            tokio::select! {
                maybe_frame = rx.recv(), if outbound_open => {
                    match maybe_frame {
                        Some(frame) => enc.send_json(&frame).await.unwrap(),
                        None => outbound_open = false,
                    }
                }
                incoming = enc.recv_json::<WireFrame>(), if received_pongs < COUNT => {
                    match incoming.unwrap() {
                        WireFrame::Pong { ts_ms } => {
                            assert_eq!(ts_ms, received_pongs);
                            received_pongs += 1;
                        }
                        other => panic!("unexpected frame on client: {other:?}"),
                    }
                }
            }
        }
        assert_eq!(received_pongs, COUNT);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn read_binary_reassembles_fragments_with_interleaved_ping_and_handles_close() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut ws = accept_ws(sock).await.unwrap();
            let msg = ws.read_binary().await.unwrap();
            assert_eq!(msg, b"hello fragmented world");
            // Flush queued pong from interleaved RFC 6455 ping before closing.
            ws.flush_pending_pong().await.unwrap();
            assert!(matches!(ws.read_binary().await, Err(WsError::Closed)));
        });

        let sock = TcpStream::connect(addr).await.unwrap();
        let mut ws = connect_ws(sock, &addr.to_string()).await.unwrap();
        let write_masked = |opcode: u8, fin: bool, payload: &[u8]| -> Vec<u8> {
            let mask = [0x12, 0x34, 0x56, 0x78];
            let mut out = vec![if fin { 0x80 } else { 0x00 } | opcode, 0x80 | (payload.len() as u8)];
            out.extend_from_slice(&mask);
            for (i, b) in payload.iter().enumerate() {
                out.push(b ^ mask[i & 3]);
            }
            out
        };
        // Fragment 1 (FIN=0, opcode=0x02)
        ws.stream
            .write_all(&write_masked(0x02, false, b"hello "))
            .await
            .unwrap();
        // Interleaved RFC 6455 Ping (FIN=1, opcode=0x09)
        ws.stream
            .write_all(&write_masked(0x09, true, b"ping"))
            .await
            .unwrap();
        // Fragment 2 (FIN=0, opcode=0x00)
        ws.stream
            .write_all(&write_masked(0x00, false, b"fragmented "))
            .await
            .unwrap();
        // Fragment 3 (FIN=1, opcode=0x00)
        ws.stream
            .write_all(&write_masked(0x00, true, b"world"))
            .await
            .unwrap();
        // Close frame (FIN=1, opcode=0x08)
        ws.stream
            .write_all(&write_masked(0x08, true, b""))
            .await
            .unwrap();
        ws.stream.flush().await.unwrap();

        server.await.unwrap();
    }

    #[tokio::test]
    async fn accept_ws_rejects_origin_wrong_version_and_wrong_path() {
        let cases = [
            // Browser cross-origin request with Origin header
            "GET /ollie-control HTTP/1.1\r\n\
             Host: 127.0.0.1:51820\r\n\
             Origin: https://evil.example\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
             Sec-WebSocket-Version: 13\r\n\r\n",
            // Wrong Sec-WebSocket-Version
            "GET /ollie-control HTTP/1.1\r\n\
             Host: 127.0.0.1:51820\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
             Sec-WebSocket-Version: 8\r\n\r\n",
            // Wrong path
            "GET /wrong-path HTTP/1.1\r\n\
             Host: 127.0.0.1:51820\r\n\
             Upgrade: websocket\r\n\
             Connection: Upgrade\r\n\
             Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
             Sec-WebSocket-Version: 13\r\n\r\n",
        ];
        for raw_req in cases {
            let (mut client, server) = tokio::io::duplex(4096);
            client.write_all(raw_req.as_bytes()).await.unwrap();
            client.flush().await.unwrap();
            let err = accept_ws(server).await.err().expect("must reject upgrade");
            assert!(matches!(err, WsError::Protocol(_)), "unexpected error: {err:?}");
        }
    }

    #[tokio::test]
    async fn rejects_oversized_and_fragmented_control_frames_and_enforces_read_binary_limited() {
        // 1. Oversized control frame (Ping len = 126 via extended 16-bit length)
        let (mut client, server) = tokio::io::duplex(4096);
        let srv_task = tokio::spawn(async move {
            let mut ws = accept_ws(server).await.unwrap();
            ws.read_binary().await
        });
        let ws = connect_ws(&mut client, "127.0.0.1:1").await.unwrap();
        let mask = [1u8, 2, 3, 4];
        let mut bad_ping = vec![0x89, 0x80 | 126, 0x00, 126];
        bad_ping.extend_from_slice(&mask);
        bad_ping.extend(std::iter::repeat_n(0xAA, 126));
        ws.stream.write_all(&bad_ping).await.unwrap();
        ws.stream.flush().await.unwrap();
        assert!(matches!(srv_task.await.unwrap(), Err(WsError::Protocol(_))));

        // 2. Fragmented control frame (FIN=0, opcode=0x09)
        let (mut client, server) = tokio::io::duplex(4096);
        let srv_task = tokio::spawn(async move {
            let mut ws = accept_ws(server).await.unwrap();
            ws.read_binary().await
        });
        let ws = connect_ws(&mut client, "127.0.0.1:1").await.unwrap();
        let frag_ping = [0x09, 0x80 | 4, 1, 2, 3, 4, 0, 0, 0, 0];
        ws.stream.write_all(&frag_ping).await.unwrap();
        ws.stream.flush().await.unwrap();
        assert!(matches!(srv_task.await.unwrap(), Err(WsError::Protocol(_))));

        // 3. read_binary_limited rejects oversized pre-auth payloads
        let (mut client, server) = tokio::io::duplex(8192);
        let srv_task = tokio::spawn(async move {
            let mut ws = accept_ws(server).await.unwrap();
            ws.read_binary_limited(64).await
        });
        let mut ws = connect_ws(&mut client, "127.0.0.1:1").await.unwrap();
        ws.write_binary(&[0x55u8; 65]).await.unwrap();
        assert!(matches!(srv_task.await.unwrap(), Err(WsError::Protocol(_))));
    }

    #[tokio::test]
    async fn chunked_header_reader_preserves_pipelined_ws_frame_bytes() {
        let (mut client, server) = tokio::io::duplex(4096);
        let mut req = b"GET /ollie-control HTTP/1.1\r\n\
            Host: 127.0.0.1:1\r\n\
            Upgrade: websocket\r\n\
            Connection: Upgrade\r\n\
            Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
            Sec-WebSocket-Version: 13\r\n\r\n"
            .to_vec();
        // Pipeline a masked binary frame "abc" immediately after HTTP headers in the same write!
        let mask = [0x11, 0x22, 0x33, 0x44];
        req.extend_from_slice(&[0x82, 0x80 | 3]);
        req.extend_from_slice(&mask);
        for (i, b) in b"abc".iter().enumerate() {
            req.push(b ^ mask[i & 3]);
        }
        client.write_all(&req).await.unwrap();
        client.flush().await.unwrap();

        let mut ws = accept_ws(server).await.unwrap();
        let msg = ws.read_binary_limited(64).await.unwrap();
        assert_eq!(msg, b"abc");
    }
}
