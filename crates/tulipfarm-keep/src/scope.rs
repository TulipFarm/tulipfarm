use keep_rs::Scope;
use uuid::Uuid;

pub const KEEP_PROFILE_PATH: &str = "/profile.md";
pub const KEEP_LESSONS_PATH: &str = "/lessons.md";

const BASE36: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";

pub fn encode_uuid_base36(id: Uuid) -> String {
    let mut n = id.as_u128();
    let mut buf = [b'0'; 25];
    let mut idx = 25usize;
    while n > 0 && idx > 0 {
        idx -= 1;
        buf[idx] = BASE36[(n % 36) as usize];
        n /= 36;
    }
    String::from_utf8(buf.to_vec()).expect("base36 is valid utf-8")
}

pub fn keep_workspace_user(workspace_id: Uuid) -> String {
    format!("ws-{}", encode_uuid_base36(workspace_id))
}

pub fn keep_member_scope(workspace_id: Uuid, membership_id: Uuid) -> Scope {
    Scope::personal(format!(
        "{}-m-{}",
        keep_workspace_user(workspace_id),
        encode_uuid_base36(membership_id)
    ))
}

pub fn keep_workspace_knowledge_scope(workspace_id: Uuid) -> Scope {
    Scope::personal(format!("{}-kb", keep_workspace_user(workspace_id)))
}

pub fn keep_conversation_scope(workspace_id: Uuid, conversation_id: Uuid) -> Scope {
    Scope::personal(format!(
        "{}-c-{}",
        keep_workspace_user(workspace_id),
        encode_uuid_base36(conversation_id)
    ))
}

pub fn keep_agent_scope(workspace_id: Uuid, agent_id: Uuid) -> Scope {
    Scope::personal(format!(
        "{}-a-{}",
        keep_workspace_user(workspace_id),
        encode_uuid_base36(agent_id)
    ))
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
        let member_user = member.user.as_deref().unwrap();
        assert!(member_user.starts_with("ws-"));
        assert!(member_user.contains("-m-"));
        assert_eq!(member_user.len(), 3 + 25 + 3 + 25);
        assert_eq!(member.project, None);
        let kb = keep_workspace_knowledge_scope(ws);
        let kb_user = kb.user.as_deref().unwrap();
        assert!(kb_user.ends_with("-kb"));
        assert_eq!(kb_user.len(), 3 + 25 + 3);
    }
}
