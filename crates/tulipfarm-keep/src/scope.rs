//! Scope builders for the Keep memory & knowledge service.
//!
//! Mirrors `packages/memory-keep/src/scope.ts` byte-for-byte.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// A Keep scope (`{ user, project? }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeepScope {
    pub user: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

/// The file that holds a member's personal memory: Keep's "You" profile.
pub const KEEP_PROFILE_PATH: &str = "/profile.md";

/// The file that holds an agent's lessons and its suggested changes.
pub const KEEP_LESSONS_PATH: &str = "/lessons.md";

const BASE36: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";

/// Encode a UUID as 25 lowercase base-36 characters, left-padded with `'0'`.
/// Matches `BigInt('0x' + uuid.replaceAll('-', '')).toString(36).padStart(25, '0')`.
pub fn encode_uuid_base36(id: Uuid) -> String {
    let mut n = id.as_u128();
    let mut buf = [b'0'; 25];
    let mut idx = 25usize;
    while n > 0 && idx > 0 {
        idx -= 1;
        buf[idx] = BASE36[(n % 36) as usize];
        n /= 36;
    }
    // SAFETY: every byte in `buf` is ASCII from `BASE36`.
    String::from_utf8(buf.to_vec()).expect("base36 is valid utf-8")
}

/// The Keep user that holds a workspace's shared memory and knowledge.
pub fn keep_workspace_user(workspace_id: Uuid) -> String {
    format!("ws-{}", encode_uuid_base36(workspace_id))
}

/// The Keep scope of one member's personal memory (keyed by membership, never project).
pub fn keep_member_scope(workspace_id: Uuid, membership_id: Uuid) -> KeepScope {
    KeepScope {
        user: format!(
            "{}-m-{}",
            keep_workspace_user(workspace_id),
            encode_uuid_base36(membership_id)
        ),
        project: None,
    }
}

/// The Keep scope of a workspace's Knowledge corpus.
pub fn keep_workspace_knowledge_scope(workspace_id: Uuid) -> KeepScope {
    KeepScope {
        user: format!("{}-kb", keep_workspace_user(workspace_id)),
        project: None,
    }
}

/// The Keep scope of one chat's compacted earlier messages.
pub fn keep_conversation_scope(workspace_id: Uuid, conversation_id: Uuid) -> KeepScope {
    KeepScope {
        user: format!(
            "{}-c-{}",
            keep_workspace_user(workspace_id),
            encode_uuid_base36(conversation_id)
        ),
        project: None,
    }
}

/// The Keep scope of one saved agent's lessons.
pub fn keep_agent_scope(workspace_id: Uuid, agent_id: Uuid) -> KeepScope {
    KeepScope {
        user: format!(
            "{}-a-{}",
            keep_workspace_user(workspace_id),
            encode_uuid_base36(agent_id)
        ),
        project: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_zero_and_max_uuid() {
        assert_eq!(encode_uuid_base36(Uuid::nil()), "0000000000000000000000000");
        assert_eq!(encode_uuid_base36(Uuid::max()), "f5lxx1zz5pnorynqglhzmsp33");
    }

    #[test]
    fn builds_member_and_knowledge_scopes() {
        let ws = Uuid::parse_str("11111111-2222-3333-4444-555555555555").unwrap();
        let mem = Uuid::parse_str("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee").unwrap();
        let member = keep_member_scope(ws, mem);
        assert!(member.user.starts_with("ws-"));
        assert!(member.user.contains("-m-"));
        assert_eq!(member.user.len(), 3 + 25 + 3 + 25);
        assert_eq!(member.project, None);
        let kb = keep_workspace_knowledge_scope(ws);
        assert!(kb.user.ends_with("-kb"));
        assert_eq!(kb.user.len(), 3 + 25 + 3);
    }
}
