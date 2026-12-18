use anyhow::{Result, ensure};
use reqwest::{Client, RequestBuilder, Response, redirect::Policy};
use serde_json::Value;
use url::Url;

use super::{Env, setting};
use tulipfarm_config::load_secret_files_map;

pub(super) struct PublicWeb {
    client: Client,
    pages: Option<Url>,
    search: Option<Url>,
    token: Option<String>,
}

fn endpoint(env: &Env, name: &str, path: &str) -> Result<Option<Url>> {
    let origin = setting(env, name, "");
    if origin.is_empty() {
        return Ok(None);
    }
    let mut url = Url::parse(origin)?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && url.path() == "/",
        "invalid {name}"
    );
    url.set_path(path);
    Ok(Some(url))
}

async fn success(request: RequestBuilder) -> Result<Response> {
    let response = request.send().await?;
    ensure!(response.status().is_success(), "health request failed");
    Ok(response)
}

pub(super) async fn ui(url: &str) -> Result<()> {
    let url = Url::parse(url)?;
    ensure!(
        url.username().is_empty() && url.password().is_none(),
        "invalid UI URL"
    );
    success(Client::builder().build()?.get(url)).await?;
    Ok(())
}

impl PublicWeb {
    pub(super) fn configured(env: &mut Env) -> Result<Option<Self>> {
        for name in [
            "FIRECRAWL_ENDPOINT",
            "FIRECRAWL_API_KEY",
            "FIRECRAWL_API_KEY_FILE",
        ] {
            ensure!(setting(env, name, "").trim().is_empty(), "removed {name}");
        }
        load_secret_files_map(env, &["HUNTSMAN_TOKEN", "SEARXNG_TOKEN"])?;
        let token = env.get("SEARXNG_TOKEN").filter(|s| !s.is_empty()).cloned();
        let pages = endpoint(env, "HUNTSMAN_ENDPOINT", "/health")?;
        let search = endpoint(env, "SEARXNG_ENDPOINT", "/healthz")?;
        if pages.is_none() && search.is_none() {
            return Ok(None);
        }
        Ok(Some(Self {
            client: Client::builder().redirect(Policy::none()).build()?,
            pages,
            search,
            token,
        }))
    }

    pub(super) async fn probe(&self) -> Result<()> {
        tokio::try_join!(self.pages(), self.search())?;
        Ok(())
    }

    async fn pages(&self) -> Result<()> {
        if let Some(url) = &self.pages {
            let response = success(self.client.get(url.clone())).await?;
            ensure!(
                response.json::<Value>().await?["success"] == true,
                "invalid Huntsman response"
            );
        }
        Ok(())
    }

    async fn search(&self) -> Result<()> {
        if let Some(url) = &self.search {
            let mut request = self.client.get(url.clone());
            if let Some(token) = &self.token {
                request = request.bearer_auth(token);
            }
            success(request).await?;
        }
        Ok(())
    }
}
