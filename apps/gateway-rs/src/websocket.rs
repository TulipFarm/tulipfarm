#![forbid(unsafe_code)]

use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, Notify};

pub const PONG_FRAME: &[u8] = &[0x8a, 0x00];
pub const POLICY_CLOSE: &[u8] = &[0x88, 0x02, 0x03, 0xf0];
const CLOSE_OPCODE: u8 = 0x8;
const LONGEST_HEADER: usize = 14;

#[derive(Debug, Default)]
pub struct FrameCursor {
    header: Vec<u8>,
    payload_left: u64,
    closed: bool,
}

impl FrameCursor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn between(&self) -> bool {
        self.header.is_empty() && self.payload_left == 0
    }

    pub fn closed(&self) -> bool {
        self.closed
    }

    fn header_size(header: &[u8]) -> Option<usize> {
        if header.len() < 2 {
            return None;
        }
        let len_byte = header[1] & 0x7f;
        let masked = (header[1] & 0x80) != 0;
        let extra = match len_byte {
            126 => 2,
            127 => 8,
            _ => 0,
        };
        Some(2 + extra + if masked { 4 } else { 0 })
    }

    fn payload_length(header: &[u8]) -> u64 {
        let len_byte = header[1] & 0x7f;
        if len_byte == 126 && header.len() >= 4 {
            u64::from(u16::from_be_bytes([header[2], header[3]]))
        } else if len_byte == 127 && header.len() >= 10 {
            u64::from_be_bytes([
                header[2], header[3], header[4], header[5], header[6], header[7], header[8],
                header[9],
            ])
        } else {
            u64::from(len_byte)
        }
    }

    pub fn read(&mut self, chunk: &[u8]) {
        let mut at = 0;
        while at < chunk.len() {
            if self.payload_left > 0 {
                let remaining = (chunk.len() - at) as u64;
                let skipped = self.payload_left.min(remaining);
                self.payload_left -= skipped;
                at += skipped as usize;
                continue;
            }
            let before = self.header.len();
            let take = (LONGEST_HEADER - before).min(chunk.len() - at);
            self.header.extend_from_slice(&chunk[at..at + take]);
            let Some(size) = Self::header_size(&self.header) else {
                at += self.header.len() - before;
                continue;
            };
            if self.header.len() < size {
                at += self.header.len() - before;
                continue;
            }
            at += size - before;
            if (self.header[0] & 0x0f) == CLOSE_OPCODE {
                self.closed = true;
            }
            self.payload_left = Self::payload_length(&self.header);
            self.header.clear();
        }
    }
}

pub async fn bridge_upgraded<C, U>(
    client: C,
    upstream: U,
    is_websocket: bool,
    keepalive_interval: Duration,
    mut revoke_rx: Option<tokio::sync::oneshot::Receiver<()>>,
) where
    C: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    U: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut client_read, client_write) = tokio::io::split(client);
    let (mut upstream_read, upstream_write) = tokio::io::split(upstream);

    let client_write = Arc::new(Mutex::new(client_write));
    let upstream_write = Arc::new(Mutex::new(upstream_write));
    let cursor = Arc::new(Mutex::new(FrameCursor::new()));
    let activity = Arc::new(Notify::new());

    let uw_c2u = upstream_write.clone();
    let (err_tx, mut err_rx) = tokio::sync::oneshot::channel::<()>();
    let err_tx = Arc::new(Mutex::new(Some(err_tx)));

    let err_c2u = err_tx.clone();
    let mut c2u = tokio::spawn(async move {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match client_read.read(&mut buf).await {
                Ok(0) => {
                    let mut w = uw_c2u.lock().await;
                    let _ = w.shutdown().await;
                    break;
                }
                Ok(n) => {
                    let mut w = uw_c2u.lock().await;
                    if w.write_all(&buf[..n]).await.is_err() {
                        if let Some(tx) = err_c2u.lock().await.take() {
                            let _ = tx.send(());
                        }
                        break;
                    }
                }
                Err(_) => {
                    if let Some(tx) = err_c2u.lock().await.take() {
                        let _ = tx.send(());
                    }
                    break;
                }
            }
        }
    });

    let cw_u2c = client_write.clone();
    let cursor_u2c = cursor.clone();
    let activity_u2c = activity.clone();
    let err_u2c = err_tx.clone();
    let mut u2c = tokio::spawn(async move {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match upstream_read.read(&mut buf).await {
                Ok(0) => {
                    let mut w = cw_u2c.lock().await;
                    let _ = w.shutdown().await;
                    break;
                }
                Ok(n) => {
                    let slice = &buf[..n];
                    let mut w = cw_u2c.lock().await;
                    if is_websocket {
                        let mut c = cursor_u2c.lock().await;
                        c.read(slice);
                        activity_u2c.notify_one();
                    }
                    if w.write_all(slice).await.is_err() {
                        if let Some(tx) = err_u2c.lock().await.take() {
                            let _ = tx.send(());
                        }
                        break;
                    }
                }
                Err(_) => {
                    if let Some(tx) = err_u2c.lock().await.take() {
                        let _ = tx.send(());
                    }
                    break;
                }
            }
        }
    });

    let keepalive = if is_websocket {
        let cw_ka = client_write.clone();
        let cursor_ka = cursor.clone();
        let activity_ka = activity.clone();
        let err_ka = err_tx;
        Some(tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = activity_ka.notified() => continue,
                    _ = tokio::time::sleep(keepalive_interval) => {
                        let mut w = cw_ka.lock().await;
                        let should_send = {
                            let c = cursor_ka.lock().await;
                            if c.closed() {
                                break;
                            }
                            c.between()
                        };
                        if should_send && w.write_all(PONG_FRAME).await.is_err() {
                            if let Some(tx) = err_ka.lock().await.take() {
                                let _ = tx.send(());
                            }
                            break;
                        }
                    }
                }
            }
        }))
    } else {
        None
    };

    let mut revoked = false;
    let mut errored = false;
    tokio::select! {
        _ = async {
            let _ = tokio::join!(&mut c2u, &mut u2c);
        } => {}
        _ = &mut err_rx => {
            errored = true;
        }
        _ = async {
            if let Some(rx) = revoke_rx.as_mut() {
                let _ = rx.await;
            } else {
                std::future::pending::<()>().await;
            }
        } => {
            revoked = true;
        }
    }

    if let Some(ka) = keepalive {
        ka.abort();
    }

    if revoked || errored {
        c2u.abort();
        u2c.abort();
        let _ = tokio::join!(c2u, u2c);

        if revoked && is_websocket {
            let can_close_cleanly = {
                let c = cursor.lock().await;
                c.between() && !c.closed()
            };
            if can_close_cleanly {
                let mut w = client_write.lock().await;
                let _ = w.write_all(POLICY_CLOSE).await;
            }
        }
        let mut cw = client_write.lock().await;
        let _ = cw.shutdown().await;
        let mut uw = upstream_write.lock().await;
        let _ = uw.shutdown().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_cursor_tracks_split_headers_and_close() {
        let mut cursor = FrameCursor::new();
        assert!(cursor.between());
        assert!(!cursor.closed());

        cursor.read(&[0x81]);
        assert!(!cursor.between());
        cursor.read(&[0x05, b'h', b'e']);
        assert!(!cursor.between());
        cursor.read(b"llo");
        assert!(cursor.between());
        assert!(!cursor.closed());

        cursor.read(POLICY_CLOSE);
        assert!(cursor.between());
        assert!(cursor.closed());
    }

    #[test]
    fn frame_cursor_handles_16bit_and_64bit_masked_lengths() {
        let mut cursor = FrameCursor::new();
        let mut f16 = vec![0x82, 0x80 | 126, 0x00, 130, 1, 2, 3, 4];
        f16.extend_from_slice(&[0xaa; 130]);
        cursor.read(&f16[..5]);
        assert!(!cursor.between());
        cursor.read(&f16[5..]);
        assert!(cursor.between());

        let mut f64 = vec![0x82, 0x80 | 127, 0, 0, 0, 0, 0, 0, 0x01, 0x00, 1, 2, 3, 4];
        f64.extend_from_slice(&[0xbb; 256]);
        cursor.read(&f64[..12]);
        assert!(!cursor.between());
        cursor.read(&f64[12..]);
        assert!(cursor.between());
    }
}
