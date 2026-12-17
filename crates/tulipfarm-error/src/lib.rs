#![forbid(unsafe_code)]

use thiserror::Error;
use tokio_postgres::error::SqlState;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorClass {
    InvalidInput,
    PermissionDenied,
    StaleState,
    TransientContention,
    InternalDefect,
}

#[derive(Debug, Error)]
pub enum DomainError {
    #[error("{message}")]
    InvalidInput {
        field: Option<String>,
        message: String,
    },
    #[error("{reason}")]
    PermissionDenied { reason: &'static str },
    #[error("{message}")]
    StaleState { message: String },
    #[error("Database contention; retry within the operation's retry budget")]
    TransientContention { sqlstate: String },
    #[error("Internal error")]
    InternalDefect { diagnostic: String },
}

impl DomainError {
    pub fn class(&self) -> ErrorClass {
        match self {
            Self::InvalidInput { .. } => ErrorClass::InvalidInput,
            Self::PermissionDenied { .. } => ErrorClass::PermissionDenied,
            Self::StaleState { .. } => ErrorClass::StaleState,
            Self::TransientContention { .. } => ErrorClass::TransientContention,
            Self::InternalDefect { .. } => ErrorClass::InternalDefect,
        }
    }

    pub fn is_retryable(&self) -> bool {
        self.class() == ErrorClass::TransientContention
    }
}

pub fn classify_sqlstate(state: Option<&SqlState>) -> ErrorClass {
    match state.map(SqlState::code) {
        Some("42501") => ErrorClass::PermissionDenied,
        Some("40001" | "40P01" | "55P03") => ErrorClass::TransientContention,
        Some(code) if code.starts_with("22") || code.starts_with("23") => ErrorClass::InvalidInput,
        _ => ErrorClass::InternalDefect,
    }
}

impl From<&tokio_postgres::Error> for DomainError {
    fn from(error: &tokio_postgres::Error) -> Self {
        match classify_sqlstate(error.code()) {
            ErrorClass::InvalidInput => Self::InvalidInput {
                field: None,
                message: "Input does not satisfy the data constraints".to_owned(),
            },
            ErrorClass::PermissionDenied => Self::PermissionDenied {
                reason: "Operation not permitted",
            },
            ErrorClass::TransientContention => Self::TransientContention {
                sqlstate: error
                    .code()
                    .map(SqlState::code)
                    .unwrap_or_default()
                    .to_owned(),
            },
            _ => Self::InternalDefect {
                diagnostic: format!("{error:?}"),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlstate_classification_is_conservative() {
        for (code, expected) in [
            ("42P01", ErrorClass::InternalDefect),
            ("42601", ErrorClass::InternalDefect),
            ("42501", ErrorClass::PermissionDenied),
            ("40P01", ErrorClass::TransientContention),
            ("55P03", ErrorClass::TransientContention),
            ("40001", ErrorClass::TransientContention),
            ("23505", ErrorClass::InvalidInput),
            ("23503", ErrorClass::InvalidInput),
            ("23514", ErrorClass::InvalidInput),
            ("22P02", ErrorClass::InvalidInput),
            ("25P02", ErrorClass::InternalDefect),
            ("57014", ErrorClass::InternalDefect),
            ("08006", ErrorClass::InternalDefect),
            ("XX000", ErrorClass::InternalDefect),
        ] {
            assert_eq!(
                classify_sqlstate(Some(&SqlState::from_code(code))),
                expected,
                "{code}"
            );
        }
        assert_eq!(classify_sqlstate(None), ErrorClass::InternalDefect);
    }

    #[test]
    fn only_contention_can_be_retried_and_internal_details_are_not_displayed() {
        let errors = [
            DomainError::InvalidInput {
                field: Some("name".to_owned()),
                message: "Name is required".to_owned(),
            },
            DomainError::PermissionDenied {
                reason: "Resource not found",
            },
            DomainError::StaleState {
                message: "Refresh the draft".to_owned(),
            },
            DomainError::InternalDefect {
                diagnostic: "private diagnostic".to_owned(),
            },
        ];
        for error in errors {
            assert!(!error.is_retryable());
            assert!(!error.to_string().contains("private diagnostic"));
        }
        assert!(
            DomainError::TransientContention {
                sqlstate: "40P01".to_owned()
            }
            .is_retryable()
        );
    }
}
