//! `GET {mount}/api/siblings` (`spec/protocol.md` §5.6). Adapters only route
//! to [`SiblingChecker::check`] and serialize what it returns.

#[cfg(feature = "siblings")]
use std::time::Duration;

use futures_util::future::join_all;
use serde::Serialize;

use crate::config::{Config, Instance, Sibling, SiblingsView};

#[derive(Debug, Serialize)]
pub struct SiblingsResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance: Option<Instance>,
    pub siblings: Vec<SiblingStatus>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct SiblingStatus {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub base_url: String,
    /// `None` serializes as `null`, never omitted: it means no check was made.
    pub healthy: Option<bool>,
}

/// Built once, at router construction.
pub struct SiblingChecker {
    view: SiblingsView,
    /// `None` when no sibling needs a check, or the client could not be built.
    #[cfg(feature = "siblings")]
    http: Option<reqwest::Client>,
}

impl SiblingChecker {
    pub fn new(config: &Config) -> Self {
        let view = config.siblings_view();
        let needs_checks = view
            .siblings
            .iter()
            .any(|sibling| !view.is_instance(sibling) && sibling.health_path().is_some());
        #[cfg(feature = "siblings")]
        let http = needs_checks.then(build_client).flatten();
        #[cfg(not(feature = "siblings"))]
        if needs_checks {
            tracing::warn!(
                "ashurbanipal: built without the `siblings` feature, so sibling health checks are off"
            );
        }
        Self {
            view,
            #[cfg(feature = "siblings")]
            http,
        }
    }

    /// Checks run concurrently on the calling task rather than spawned, so
    /// this works on whichever runtime the adapter's framework uses.
    pub async fn check(&self) -> SiblingsResponse {
        let checks = self.view.siblings.iter().map(|sibling| async move {
            let healthy = if self.view.is_instance(sibling) {
                Some(true)
            } else {
                self.probe(sibling).await
            };
            SiblingStatus {
                name: sibling.name.clone(),
                label: sibling.label.clone(),
                base_url: sibling.base_url.clone(),
                healthy,
            }
        });
        SiblingsResponse {
            instance: self.view.instance.clone(),
            siblings: join_all(checks).await,
            warnings: self.view.warnings.clone(),
        }
    }

    /// `None`: no check was made. `Some(false)`: any failure, including an
    /// unresolvable `base_url`.
    #[cfg(feature = "siblings")]
    async fn probe(&self, sibling: &Sibling) -> Option<bool> {
        let health_path = sibling.health_path()?;
        let http = self.http.as_ref()?;
        let Some(url) = health_url(&sibling.base_url, health_path) else {
            return Some(false);
        };
        Some(matches!(
            http.get(url).send().await,
            Ok(resp) if resp.status().is_success()
        ))
    }

    #[cfg(not(feature = "siblings"))]
    async fn probe(&self, _sibling: &Sibling) -> Option<bool> {
        None
    }
}

#[cfg(feature = "siblings")]
fn build_client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .inspect_err(|e| {
            tracing::warn!(error = %e, "ashurbanipal: sibling health checks are off: no HTTP client");
        })
        .ok()
}

/// Resolves against the sibling's origin, not its path.
#[cfg(feature = "siblings")]
fn health_url(base_url: &str, health_path: &str) -> Option<String> {
    let scheme_end = base_url.find("://")? + 3;
    let host_end = base_url[scheme_end..]
        .find('/')
        .map(|i| scheme_end + i)
        .unwrap_or(base_url.len());
    Some(format!("{}{}", &base_url[..host_end], health_path))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Port 9 refuses at once, so any check made is a fast `Some(false)`.
    const CONFIG: &str = r#"
        enabled = true

        [instance]
        name = "orders"
        label = "dev"

        [[siblings]]
        name = "orders"
        label = "dev"
        base_url = "http://127.0.0.1:9/__ashurbanipal"
        health_path = "/health"

        [[siblings]]
        name = "billing"
        base_url = "http://127.0.0.1:9/__ashurbanipal"
        health_path = "/health"

        [[siblings]]
        name = "no-path"
        base_url = "http://127.0.0.1:9/__ashurbanipal"

        [[siblings]]
        name = "empty-path"
        base_url = "http://127.0.0.1:9/__ashurbanipal"
        health_path = ""
    "#;

    #[tokio::test]
    async fn only_siblings_with_a_health_path_are_checked() {
        let checker = SiblingChecker::new(&Config::from_toml(CONFIG).unwrap());
        let healthy: Vec<_> = checker
            .check()
            .await
            .siblings
            .into_iter()
            .map(|s| s.healthy)
            .collect();
        #[cfg(feature = "siblings")]
        let expected = [Some(true), Some(false), None, None];
        #[cfg(not(feature = "siblings"))]
        let expected = [Some(true), None, None, None];
        assert_eq!(healthy, expected);
    }

    #[test]
    fn unchecked_is_serialized_as_null() {
        let status = SiblingStatus {
            name: "billing".into(),
            label: None,
            base_url: "http://127.0.0.1:9".into(),
            healthy: None,
        };
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({ "name": "billing", "base_url": "http://127.0.0.1:9", "healthy": null })
        );
    }

    #[cfg(feature = "siblings")]
    #[test]
    fn health_url_resolves_against_origin() {
        assert_eq!(
            health_url("https://billing.internal.vpn/__ashurbanipal", "/health"),
            Some("https://billing.internal.vpn/health".to_string())
        );
        assert_eq!(
            health_url("http://localhost:4001/__ashurbanipal", "/healthz"),
            Some("http://localhost:4001/healthz".to_string())
        );
        assert_eq!(health_url("not-a-url", "/health"), None);
    }
}
