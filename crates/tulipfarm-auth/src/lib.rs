//! Authentication primitives for TulipFarm: Better Auth session verification and
//! personal access tokens (`tfp_...`).

pub mod access_token;
pub mod error;
pub mod session;

pub use access_token::{
    AccessTokenScope, MintedAccessToken, ParsedAccessToken, TokenPrincipal, access_token_digest,
    bearer_value, looks_like_access_token, mint_access_token, parse_access_token,
    verify_access_token,
};
pub use error::{AuthError, Result};
pub use session::{
    AuthenticatedSession, SECURE_SESSION_COOKIE_NAME, SESSION_COOKIE_NAME, SessionRecord,
    SessionUser, extract_session_token, get_session_from_headers, sign_session_token,
    verify_signed_session_token,
};
