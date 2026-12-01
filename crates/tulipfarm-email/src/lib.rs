#![forbid(unsafe_code)]

use chrono::{DateTime, Utc};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use url::Url;

const MAGIC_LINK_HTML: &str = include_str!("../templates/magic-link.html");
const MAGIC_LINK_TXT: &str = include_str!("../templates/magic-link.txt");
const PASSWORD_RESET_HTML: &str = include_str!("../templates/password-reset.html");
const PASSWORD_RESET_TXT: &str = include_str!("../templates/password-reset.txt");
const INVITATION_HTML: &str = include_str!("../templates/invitation.html");
const INVITATION_TXT: &str = include_str!("../templates/invitation.txt");
const TEST_HTML: &str = include_str!("../templates/test.html");
const TEST_TXT: &str = include_str!("../templates/test.txt");
const CREDIT_ALERT_HTML: &str = include_str!("../templates/credit-alert.html");
const CREDIT_ALERT_TXT: &str = include_str!("../templates/credit-alert.txt");

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedEmail {
    pub subject: String,
    pub html: String,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct MagicLinkEmailProps<'a> {
    pub email: &'a str,
    pub url: &'a str,
    pub expires_in_minutes: u32,
}

#[derive(Debug, Clone)]
pub struct PasswordResetEmailProps<'a> {
    pub email: &'a str,
    pub url: &'a str,
    pub expires_in_minutes: u32,
}

#[derive(Debug, Clone)]
pub struct InvitationEmailProps<'a> {
    pub url: &'a str,
    pub email: Option<&'a str>,
    pub workspace_name: Option<&'a str>,
    pub expires_at: Option<&'a str>,
}

#[derive(Debug, Clone)]
pub struct TestEmailProps<'a> {
    pub sent_at: &'a str,
    pub app_url: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreditAlertLevel {
    Low,
    Grace,
    Stopped,
}

#[derive(Debug, Clone)]
pub struct CreditAlertEmailProps<'a> {
    pub level: CreditAlertLevel,
    pub workspace_name: &'a str,
    pub available: f64,
    pub granted: Option<f64>,
    pub grace: Option<f64>,
    pub url: &'a str,
    pub support_email: Option<&'a str>,
}

pub fn render_magic_link(props: &MagicLinkEmailProps<'_>) -> RenderedEmail {
    let (app_origin, app_host) = url_origin_and_host(props.url);
    let expires = props.expires_in_minutes.to_string();
    let flags = [("has_app_url", app_origin.is_some())];
    let vars = [
        ("email", props.email),
        ("url", props.url),
        ("expires_in_minutes", expires.as_str()),
        ("app_origin", app_origin.as_deref().unwrap_or("")),
        ("app_host", app_host.as_deref().unwrap_or("")),
    ];
    RenderedEmail {
        subject: "Sign in to TulipFarm".to_string(),
        html: render_template(MAGIC_LINK_HTML, &flags, &vars, true),
        text: normalize_plain_text(&render_template(MAGIC_LINK_TXT, &flags, &vars, false)),
    }
}

pub fn render_password_reset(props: &PasswordResetEmailProps<'_>) -> RenderedEmail {
    let (app_origin, app_host) = url_origin_and_host(props.url);
    let expires = props.expires_in_minutes.to_string();
    let flags = [("has_app_url", app_origin.is_some())];
    let vars = [
        ("email", props.email),
        ("url", props.url),
        ("expires_in_minutes", expires.as_str()),
        ("app_origin", app_origin.as_deref().unwrap_or("")),
        ("app_host", app_host.as_deref().unwrap_or("")),
    ];
    RenderedEmail {
        subject: "Reset your TulipFarm password".to_string(),
        html: render_template(PASSWORD_RESET_HTML, &flags, &vars, true),
        text: normalize_plain_text(&render_template(PASSWORD_RESET_TXT, &flags, &vars, false)),
    }
}

pub fn render_invitation(props: &InvitationEmailProps<'_>) -> RenderedEmail {
    let (app_origin, app_host) = url_origin_and_host(props.url);
    let title = match props.workspace_name.filter(|s| !s.is_empty()) {
        Some(ws) => format!("Join {ws}"),
        None => "You're invited to TulipFarm".to_string(),
    };
    let title_upper = title.to_uppercase();
    let description = match props.email.filter(|s| !s.is_empty()) {
        Some(email) => format!(
            "Sign in with {email} to join this workspace. Only this verified email can use the link once."
        ),
        None => "Sign in with this email address to join the workspace. This invitation expires seven days after it was created.".to_string(),
    };
    let formatted_expires = props
        .expires_at
        .filter(|s| !s.is_empty())
        .map(format_utc_timestamp);
    let flags = [
        ("has_expires_at", formatted_expires.is_some()),
        ("has_app_url", app_origin.is_some()),
    ];
    let vars = [
        ("title", title.as_str()),
        ("title_upper", title_upper.as_str()),
        ("description", description.as_str()),
        ("url", props.url),
        ("expires_at", formatted_expires.as_deref().unwrap_or("")),
        ("app_origin", app_origin.as_deref().unwrap_or("")),
        ("app_host", app_host.as_deref().unwrap_or("")),
    ];
    RenderedEmail {
        subject: "You're invited to TulipFarm".to_string(),
        html: render_template(INVITATION_HTML, &flags, &vars, true),
        text: normalize_plain_text(&render_template(INVITATION_TXT, &flags, &vars, false)),
    }
}

pub fn render_test(props: &TestEmailProps<'_>) -> RenderedEmail {
    let (app_origin, app_host) = props
        .app_url
        .filter(|s| !s.is_empty())
        .map(url_origin_and_host)
        .unwrap_or((None, None));
    let flags = [("has_app_url", app_origin.is_some())];
    let vars = [
        ("sent_at", props.sent_at),
        ("app_origin", app_origin.as_deref().unwrap_or("")),
        ("app_host", app_host.as_deref().unwrap_or("")),
    ];
    RenderedEmail {
        subject: "TulipFarm test email".to_string(),
        html: render_template(TEST_HTML, &flags, &vars, true),
        text: normalize_plain_text(&render_template(TEST_TXT, &flags, &vars, false)),
    }
}

pub fn credit_alert_subject(level: CreditAlertLevel, workspace_name: &str) -> String {
    match level {
        CreditAlertLevel::Low => format!("{workspace_name} has used 90% of its credits"),
        CreditAlertLevel::Grace => {
            format!("{workspace_name} is out of credits and running on grace")
        }
        CreditAlertLevel::Stopped => format!("Work is paused in {workspace_name}: out of credits"),
    }
}

pub fn render_credit_alert(props: &CreditAlertEmailProps<'_>) -> RenderedEmail {
    let (app_origin, app_host) = url_origin_and_host(props.url);
    let subject = credit_alert_subject(props.level, props.workspace_name);
    let available_credits = format_credits(props.available);
    let granted_credits = props.granted.map(format_credits);
    let grace_credits = props.grace.map(format_credits);
    let grace_left = props.grace.map(|g| {
        let clamped = (props.available + g).clamp(0.0, g.max(0.0));
        format_amount(clamped)
    });

    let support = props.support_email.filter(|s| !s.is_empty());
    let action_label = if support.is_some() {
        "Contact us to add credits"
    } else {
        "Add credits"
    };
    let (action_href, action_href_plain) = match support {
        Some(email) => {
            let encoded_subject =
                encode_uri_component(&format!("Add credits: {}", props.workspace_name));
            (
                format!("mailto:{email}?subject={encoded_subject}"),
                format!("{email}?subject={encoded_subject}"),
            )
        }
        None => (props.url.to_string(), props.url.to_string()),
    };

    let stops = "model calls, agent runs and sandboxes";
    let (eyebrow, title, description) = match props.level {
        CreditAlertLevel::Low => (
            "Credits running low",
            format!("{available_credits} left"),
            format!(
                "{} has used 90% of its credits. Add credits so {stops} keep running.",
                props.workspace_name
            ),
        ),
        CreditAlertLevel::Grace => (
            "Running on grace credits",
            format!("{} is out of credits", props.workspace_name),
            format!(
                "Work continues on grace credits for now. When they run out, {stops} pause until you add credits."
            ),
        ),
        CreditAlertLevel::Stopped => (
            "Work paused",
            format!("{} is out of credits", props.workspace_name),
            "Model calls, agent runs and sandboxes are paused until you add credits.".to_string(),
        ),
    };
    let title_upper = title.to_uppercase();

    let flags = [
        ("has_granted", props.granted.is_some()),
        ("has_grace", props.grace.is_some()),
        ("not_low", props.level != CreditAlertLevel::Low),
        ("has_support_email", support.is_some()),
        ("has_app_url", app_origin.is_some()),
    ];
    let vars = [
        ("preheader", subject.as_str()),
        ("eyebrow", eyebrow),
        ("title", title.as_str()),
        ("title_upper", title_upper.as_str()),
        ("description", description.as_str()),
        ("action_href", action_href.as_str()),
        ("action_href_plain", action_href_plain.as_str()),
        ("action_label", action_label),
        ("available_credits", available_credits.as_str()),
        ("granted_credits", granted_credits.as_deref().unwrap_or("")),
        ("grace_left", grace_left.as_deref().unwrap_or("")),
        ("grace_credits", grace_credits.as_deref().unwrap_or("")),
        ("support_email", support.unwrap_or("")),
        ("workspace_name", props.workspace_name),
        ("url", props.url),
        ("app_origin", app_origin.as_deref().unwrap_or("")),
        ("app_host", app_host.as_deref().unwrap_or("")),
    ];

    let html = render_template(CREDIT_ALERT_HTML, &flags, &vars, true);
    let text = normalize_plain_text(&render_template(CREDIT_ALERT_TXT, &flags, &vars, false));

    RenderedEmail {
        subject,
        html,
        text,
    }
}

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#x27;"),
            _ => out.push(ch),
        }
    }
    out
}

fn render_template(
    template: &str,
    flags: &[(&str, bool)],
    vars: &[(&str, &str)],
    escape_values: bool,
) -> String {
    let mut after_blocks = template.to_string();
    for &(flag, enabled) in flags {
        after_blocks = apply_block(&after_blocks, "if", flag, enabled);
        after_blocks = apply_block(&after_blocks, "unless", flag, !enabled);
    }

    let mut out = String::with_capacity(after_blocks.len());
    let mut rest = after_blocks.as_str();
    while let Some(start) = rest.find("[[") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("]]") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let key = &after_open[..end];
        if let Some(&(_, value)) = vars.iter().find(|&&(name, _)| name == key) {
            if escape_values {
                out.push_str(&escape_html(value));
            } else {
                out.push_str(value);
            }
        } else {
            out.push_str(&rest[start..start + 2 + end + 2]);
        }
        rest = &after_open[end + 2..];
    }
    out.push_str(rest);
    out
}

fn apply_block(input: &str, kind: &str, flag: &str, keep: bool) -> String {
    let open = format!("[[#{kind} {flag}]]");
    let close = format!("[[/{kind} {flag}]]");
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find(&open) {
        result.push_str(&rest[..start]);
        let after_open = &rest[start + open.len()..];
        let Some(end) = after_open.find(&close) else {
            result.push_str(&rest[start..]);
            return result;
        };
        if keep {
            result.push_str(&after_open[..end]);
        }
        rest = &after_open[end + close.len()..];
    }
    result.push_str(rest);
    result
}

fn normalize_plain_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut consecutive_newlines = 0usize;
    for ch in input.trim().chars() {
        if ch == '\n' {
            consecutive_newlines += 1;
            if consecutive_newlines <= 2 {
                out.push('\n');
            }
        } else {
            consecutive_newlines = 0;
            out.push(ch);
        }
    }
    out
}

fn url_origin_and_host(raw: &str) -> (Option<String>, Option<String>) {
    let Ok(parsed) = Url::parse(raw) else {
        return (None, None);
    };
    let Some(host) = parsed.host_str() else {
        return (None, None);
    };
    let host_with_port = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    };
    let origin = format!("{}://{host_with_port}", parsed.scheme());
    (Some(origin), Some(host_with_port))
}

fn format_utc_timestamp(raw: &str) -> String {
    match DateTime::parse_from_rfc3339(raw) {
        Ok(dt) => dt
            .with_timezone(&Utc)
            .format("%a, %d %b %Y %H:%M:%S GMT")
            .to_string(),
        Err(_) => raw.to_string(),
    }
}

fn format_amount(value: f64) -> String {
    let rounded = (value * 100.0).round() / 100.0;
    let normalized = if rounded == 0.0 { 0.0 } else { rounded };
    let negative = normalized.is_sign_negative();
    let abs = normalized.abs();
    let fixed = format!("{abs:.2}");
    let (int_part, frac_part) = fixed.split_once('.').unwrap_or((fixed.as_str(), ""));
    let trimmed_frac = frac_part.trim_end_matches('0');

    let mut with_commas = String::with_capacity(int_part.len() + int_part.len() / 3);
    for (idx, ch) in int_part.chars().rev().enumerate() {
        if idx > 0 && idx % 3 == 0 {
            with_commas.push(',');
        }
        with_commas.push(ch);
    }
    let formatted_int: String = with_commas.chars().rev().collect();

    let mut out = String::new();
    if negative {
        out.push('-');
    }
    out.push_str(&formatted_int);
    if !trimmed_frac.is_empty() {
        out.push('.');
        out.push_str(trimmed_frac);
    }
    out
}

fn format_credits(value: f64) -> String {
    let unit = if (value - 1.0).abs() < f64::EPSILON {
        "credit"
    } else {
        "credits"
    };
    format!("{} {unit}", format_amount(value))
}

fn encode_uri_component(input: &str) -> String {
    const SET: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    utf8_percent_encode(input, SET).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_no_leftover_tokens(email: &RenderedEmail) {
        assert!(
            !email.html.contains("[["),
            "leftover token in html: {}",
            email.html
        );
        assert!(
            !email.text.contains("[["),
            "leftover token in text: {}",
            email.text
        );
    }

    #[test]
    fn renders_magic_link_with_rich_html_and_plain_text() {
        let email = render_magic_link(&MagicLinkEmailProps {
            email: "alice@example.com",
            url: "https://app.tulipfarm.ai/magic?token=abc&next=/",
            expires_in_minutes: 15,
        });
        assert_eq!(email.subject, "Sign in to TulipFarm");
        assert_no_leftover_tokens(&email);
        assert!(email.html.contains("<!DOCTYPE html"));
        assert!(email.html.contains("prefers-color-scheme:dark"));
        assert!(email.html.contains("alice@example.com"));
        assert!(
            email
                .html
                .contains("https://app.tulipfarm.ai/apple-touch-icon.png")
        );
        assert!(
            email
                .html
                .contains("https://app.tulipfarm.ai/magic?token=abc&amp;next=/")
        );
        assert!(email.html.contains("app.tulipfarm.ai"));
        assert!(email.text.contains("15 minutes"));
        assert!(email.text.contains("alice@example.com"));
    }

    #[test]
    fn renders_password_reset_with_escaping() {
        let email = render_password_reset(&PasswordResetEmailProps {
            email: "bob@example.com",
            url: "https://app.tulipfarm.ai/reset?a=1&b=2",
            expires_in_minutes: 60,
        });
        assert_eq!(email.subject, "Reset your TulipFarm password");
        assert_no_leftover_tokens(&email);
        assert!(email.html.contains("Choose a new password"));
        assert!(email.html.contains("a=1&amp;b=2"));
        assert!(email.text.contains("60 minutes"));
    }

    #[test]
    fn renders_invitation_with_optional_fields_and_escaping() {
        let with_all = render_invitation(&InvitationEmailProps {
            url: "https://app.tulipfarm.ai/invite?x=1&y=2",
            email: Some("a@b.com"),
            workspace_name: Some("A <B> & Co"),
            expires_at: Some("2026-12-01T12:00:00Z"),
        });
        assert_eq!(with_all.subject, "You're invited to TulipFarm");
        assert_no_leftover_tokens(&with_all);
        assert!(with_all.html.contains("Join A &lt;B&gt; &amp; Co"));
        assert!(with_all.html.contains("x=1&amp;y=2"));
        assert!(
            with_all
                .html
                .contains("Expires Tue, 01 Dec 2026 12:00:00 GMT.")
        );
        assert!(
            with_all
                .text
                .contains("Expires Tue, 01 Dec 2026 12:00:00 GMT.")
        );

        let minimal = render_invitation(&InvitationEmailProps {
            url: "https://app.tulipfarm.ai/invite/abc",
            email: None,
            workspace_name: None,
            expires_at: None,
        });
        assert_no_leftover_tokens(&minimal);
        assert!(minimal.html.contains("You&#x27;re invited to TulipFarm"));
        assert!(!minimal.html.contains("Expires "));
        assert!(!minimal.text.contains("Expires "));

        let literal_token = render_invitation(&InvitationEmailProps {
            url: "https://app.tulipfarm.ai/invite/secret-token",
            email: Some("a@b.com"),
            workspace_name: Some("[[url]]"),
            expires_at: None,
        });
        assert!(literal_token.html.contains("Join [[url]]"));
        assert!(literal_token.text.contains("JOIN [[URL]]"));
        assert!(!literal_token.html.contains("Join https://app.tulipfarm.ai"));
    }

    #[test]
    fn renders_test_email_with_and_without_app_url() {
        let with_url = render_test(&TestEmailProps {
            sent_at: "Tue, 01 Dec 2026 00:00:00 GMT",
            app_url: Some("https://app.tulipfarm.ai"),
        });
        assert_eq!(with_url.subject, "TulipFarm test email");
        assert_no_leftover_tokens(&with_url);
        assert!(with_url.html.contains("Open TulipFarm"));
        assert!(
            with_url
                .html
                .contains("https://app.tulipfarm.ai/apple-touch-icon.png")
        );
        assert!(with_url.html.contains("app.tulipfarm.ai"));

        let without_url = render_test(&TestEmailProps {
            sent_at: "Tue, 01 Dec 2026 00:00:00 GMT",
            app_url: None,
        });
        assert_no_leftover_tokens(&without_url);
        assert!(!without_url.html.contains("Open TulipFarm"));
        assert!(!without_url.html.contains("apple-touch-icon.png"));
        assert!(without_url.text.contains("tulipfarm."));
    }

    #[test]
    fn renders_credit_alert_across_levels_and_support_email() {
        let low = render_credit_alert(&CreditAlertEmailProps {
            level: CreditAlertLevel::Low,
            workspace_name: "Acme",
            available: 420.0,
            granted: Some(5000.0),
            grace: Some(1000.0),
            url: "https://app.tulipfarm.ai/acme/settings/usage",
            support_email: None,
        });
        assert_eq!(low.subject, "Acme has used 90% of its credits");
        assert_no_leftover_tokens(&low);
        assert!(low.html.contains("420 credits left"));
        assert!(low.html.contains("5,000 credits granted so far"));
        assert!(low.html.contains("1,000"));
        assert!(!low.html.contains("Storage is still charged each day"));
        assert!(low.html.contains("Add credits"));

        let stopped = render_credit_alert(&CreditAlertEmailProps {
            level: CreditAlertLevel::Stopped,
            workspace_name: "Acme & Co",
            available: -1000.0,
            granted: None,
            grace: None,
            url: "https://app.tulipfarm.ai/acme/settings/usage",
            support_email: Some("billing@tulipfarm.ai"),
        });
        assert_eq!(
            stopped.subject,
            "Work is paused in Acme & Co: out of credits"
        );
        assert_no_leftover_tokens(&stopped);
        assert!(stopped.html.contains("Storage is still charged each day"));
        assert!(stopped.html.contains("Contact us to add credits"));
        assert!(
            stopped
                .html
                .contains("mailto:billing@tulipfarm.ai?subject=Add%20credits%3A%20Acme%20%26%20Co")
        );
        assert!(!stopped.html.contains("granted so far"));
        assert!(!stopped.html.contains("Grace credits:"));
    }
}
