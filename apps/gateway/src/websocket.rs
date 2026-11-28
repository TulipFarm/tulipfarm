//! RFC 6455 WebSocket frame boundary tracker and unsolicited pong keepalive
//! (port of `src/websocket.ts`).

#![forbid(unsafe_code)]

/// Unsolicited pong frame (FIN=1, opcode=0xA, len=0).
pub const PONG_FRAME: [u8; 2] = [0x8a, 0x00];
/// WebSocket close frame with status 1008 (Policy Violation).
pub const POLICY_CLOSE_FRAME: [u8; 4] = [0x88, 0x02, 0x03, 0xf0];

const CLOSE_OPCODE: u8 = 0x8;
const LONGEST_HEADER: usize = 14;

fn header_size(header: &[u8]) -> Option<usize> {
    if header.len() < 2 {
        return None;
    }
    let len = header[1] & 0x7f;
    let masked = (header[1] & 0x80) != 0;
    let ext = match len {
        126 => 2,
        127 => 8,
        _ => 0,
    };
    Some(2 + ext + if masked { 4 } else { 0 })
}

fn payload_length(header: &[u8]) -> u64 {
    let len = header[1] & 0x7f;
    match len {
        126 => u16::from_be_bytes([header[2], header[3]]) as u64,
        127 => u64::from_be_bytes([
            header[2], header[3], header[4], header[5], header[6], header[7], header[8], header[9],
        ]),
        _ => len as u64,
    }
}

/// Follows a WebSocket byte stream frame by frame so a keepalive pong or close frame
/// is only ever inserted cleanly between frames.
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

    pub fn read(&mut self, chunk: &[u8]) {
        let mut at = 0usize;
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
            let Some(size) = header_size(&self.header) else {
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
            self.payload_left = payload_length(&self.header);
            self.header.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_with_16bit_length_is_between_only_after_last_payload_byte() {
        let mut cursor = FrameCursor::new();
        // FIN + text, len=126, 2-byte length = 130
        let mut frame = vec![0x81, 126, 0x00, 130];
        frame.extend(std::iter::repeat_n(b'a', 130));
        cursor.read(&frame[..3]);
        assert!(!cursor.between());
        cursor.read(&frame[3..10]);
        assert!(!cursor.between());
        cursor.read(&frame[10..frame.len() - 1]);
        assert!(!cursor.between());
        cursor.read(&frame[frame.len() - 1..]);
        assert!(cursor.between());
        assert!(!cursor.closed());
    }

    #[test]
    fn masked_64bit_frame_followed_by_next_frame_in_one_chunk() {
        let mut cursor = FrameCursor::new();
        let mut chunk = vec![0x82, 0x80 | 127, 0, 0, 0, 0, 0, 0, 0, 4, 1, 2, 3, 4];
        chunk.extend_from_slice(&[9, 8, 7, 6]); // 4-byte payload
        chunk.extend_from_slice(&[0x81, 0x02, b'o', b'k']); // next frame
        cursor.read(&chunk);
        assert!(cursor.between());
        assert!(!cursor.closed());
    }

    #[test]
    fn close_frame_marks_stream_closed() {
        let mut cursor = FrameCursor::new();
        cursor.read(&POLICY_CLOSE_FRAME);
        assert!(cursor.between());
        assert!(cursor.closed());
    }
}
