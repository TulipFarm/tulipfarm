use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanActor {
    pub user_id: String,
    pub membership_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppActor {
    pub app_id: Uuid,
    pub release_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub viewer: Option<HumanActor>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Actor {
    Human(HumanActor),
    Agent {
        #[serde(rename = "runId")]
        run_id: Uuid,
    },
    App(AppActor),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceRole {
    Admin,
    Member,
}

impl WorkspaceRole {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "admin" => Some(Self::Admin),
            "member" => Some(Self::Member),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TeamRole {
    Member,
    Manager,
}

impl TeamRole {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "member" => Some(Self::Member),
            "manager" => Some(Self::Manager),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Membership {
    pub id: Uuid,
    pub user_id: String,
    pub role: WorkspaceRole,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TablePermission {
    #[serde(rename = "table.schema.manage")]
    SchemaManage,
    #[serde(rename = "table.row.create")]
    RowCreate,
    #[serde(rename = "table.row.read")]
    RowRead,
    #[serde(rename = "table.row.update")]
    RowUpdate,
    #[serde(rename = "table.row.delete")]
    RowDelete,
    #[serde(rename = "table.create")]
    Create,
}

impl TablePermission {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SchemaManage => "table.schema.manage",
            Self::RowCreate => "table.row.create",
            Self::RowRead => "table.row.read",
            Self::RowUpdate => "table.row.update",
            Self::RowDelete => "table.row.delete",
            Self::Create => "table.create",
        }
    }

    pub fn is_row_write(self) -> bool {
        matches!(self, Self::RowCreate | Self::RowUpdate | Self::RowDelete)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum IntegrationPermission {
    #[serde(rename = "integration.read")]
    Read,
    #[serde(rename = "integration.use")]
    Use,
    #[serde(rename = "integration.manage")]
    Manage,
    #[serde(rename = "integration.create")]
    Create,
    #[serde(rename = "github.issue.read")]
    GithubIssueRead,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SlackPermission {
    #[serde(rename = "slack.message.send")]
    MessageSend,
    #[serde(rename = "slack.thread.reply")]
    ThreadReply,
    #[serde(rename = "slack.reaction.add")]
    ReactionAdd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AssetPermission {
    Table(TablePermission),
    Integration(IntegrationPermission),
    Slack(SlackPermission),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentPermission {
    Read,
    Edit,
    Delete,
    Invoke,
    Manage,
}

impl AgentPermission {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Edit => "edit",
            Self::Delete => "delete",
            Self::Invoke => "invoke",
            Self::Manage => "manage",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SkillPermission {
    Read,
    Use,
    Manage,
}

impl SkillPermission {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Use => "use",
            Self::Manage => "manage",
        }
    }
}
