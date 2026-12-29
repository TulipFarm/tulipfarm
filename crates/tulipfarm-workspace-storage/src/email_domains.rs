use std::collections::HashSet;
use std::sync::LazyLock;

static DISPOSABLE: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    include_str!("../../../packages/workspaces/data/disposable-email-domains.txt")
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .collect()
});

const PERSONAL_BRANDS: [&str; 24] = [
    "aol",
    "comcast",
    "fastmail",
    "free",
    "gmail",
    "gmx",
    "googlemail",
    "hotmail",
    "icloud",
    "live",
    "mail",
    "msn",
    "naver",
    "orange",
    "outlook",
    "proton",
    "protonmail",
    "rediffmail",
    "tuta",
    "tutanota",
    "yahoo",
    "yandex",
    "ymail",
    "zoho",
];

const PERSONAL_DOMAINS: [&str; 18] = [
    "126.com",
    "139.com",
    "163.com",
    "att.net",
    "btinternet.com",
    "daum.net",
    "duck.com",
    "hey.com",
    "mac.com",
    "me.com",
    "mozmail.com",
    "pm.me",
    "privaterelay.appleid.com",
    "qq.com",
    "sbcglobal.net",
    "verizon.net",
    "web.de",
    "yeah.net",
];

fn domain(address: &str) -> Option<String> {
    let address = address.trim().to_lowercase();
    let (_, domain) = address.split_once('@')?;
    let domain = domain.trim_end_matches('.');
    (!domain.is_empty() && !domain.contains('@')).then(|| domain.to_owned())
}

#[derive(Clone, Debug, Default)]
pub struct DisposableEmails {
    off: bool,
    extra: HashSet<String>,
}

impl DisposableEmails {
    pub fn new(blocking: Option<&str>, extra: Option<&str>) -> Self {
        Self {
            off: blocking.is_some_and(|value| value.trim().eq_ignore_ascii_case("false")),
            extra: extra
                .unwrap_or_default()
                .split(',')
                .map(|entry| entry.trim().trim_matches('.').to_lowercase())
                .filter(|entry| !entry.is_empty())
                .collect(),
        }
    }

    pub fn blocks(&self, address: &str) -> bool {
        if self.off {
            return false;
        }
        let Some(domain) = domain(address) else {
            return false;
        };
        let mut candidate = domain.as_str();
        loop {
            if DISPOSABLE.contains(candidate) || self.extra.contains(candidate) {
                return true;
            }
            let Some((_, parent)) = candidate.split_once('.') else {
                return false;
            };
            candidate = parent;
        }
    }
}

pub fn same_company(left: &str, right: &str) -> bool {
    let (Some(left), Some(right)) = (domain(left), domain(right)) else {
        return false;
    };
    let brand = left.split('.').next().unwrap_or_default();
    left == right && !PERSONAL_BRANDS.contains(&brand) && !PERSONAL_DOMAINS.contains(&left.as_str())
}
