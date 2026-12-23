use serde::{Deserialize, Serialize};

/// Everything a host can configure. The default is a disabled viewer.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Config {
    /// Turns the viewer on. Fail-closed: disabled unless the host enables it
    /// (`spec/protocol.md` §4).
    pub enabled: bool,
    /// Page sizes and the query timeout.
    pub limits: Limits,
    /// This instance's own name and label, as `/api/siblings` reports them.
    pub instance: Option<Instance>,
    /// Other services to list in the UI.
    pub siblings: Vec<Sibling>,
    /// `Host` headers the viewer answers to, as `name` or `name:port`;
    /// empty turns the check off (`spec/protocol.md` §3.1).
    pub allowed_hosts: Vec<String>,
    /// Sends the UI page uncompressed whatever `Accept-Encoding` says
    /// (`spec/protocol.md` §5.1).
    pub disable_page_compression: bool,
}

/// This instance's own name and label. Labels are opaque host strings: echoed,
/// never parsed or acted on (`spec/protocol.md` §4).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct Instance {
    /// The service's name. An empty one makes the whole `instance` ignored.
    pub name: String,
    /// Which copy of the service this is. An empty one makes the whole
    /// `instance` ignored.
    pub label: String,
}

/// Bounds on what one request can ask of the database.
#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct Limits {
    /// Rows per page when the request gives no `limit`. Default 50.
    pub default_page_size: u32,
    /// The most rows a page can have; a larger `limit` is lowered to it.
    /// Default 100; 0 means the default.
    pub max_page_size: u32,
    /// How long one query may run, in seconds. Default 5; 0 means the
    /// default.
    pub query_timeout_secs: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            default_page_size: 50,
            max_page_size: 100,
            query_timeout_secs: 5,
        }
    }
}

impl Limits {
    /// The most rows a page can have. A configured 0 falls back to the default.
    pub fn effective_max_page_size(&self) -> u32 {
        match self.max_page_size {
            0 => Limits::default().max_page_size,
            size => size,
        }
    }

    /// The query timeout to apply, in seconds. A configured 0 falls back
    /// to the default: 0 would disable the engine's statement timeout
    /// (`spec/protocol.md` §6).
    pub fn effective_query_timeout_secs(&self) -> u32 {
        match self.query_timeout_secs {
            0 => Limits::default().query_timeout_secs,
            secs => secs,
        }
    }
}

/// Another service the UI lists, with a link and an optional health check.
#[derive(Debug, Clone, Deserialize)]
pub struct Sibling {
    /// The service's name.
    pub name: String,
    /// Where the service is reached, scheme included.
    pub base_url: String,
    /// The path to request for the health check, starting with `/`. It is
    /// joined to the scheme and host of `base_url`, dropping any path there.
    pub health_path: Option<String>,
    /// Which copy of the service this is. A sibling whose name and label both
    /// match [`Config::instance`] is this instance.
    pub label: Option<String>,
}

impl Sibling {
    /// The configured health path. `None` when absent or empty: the
    /// sibling is listed but never checked.
    pub fn health_path(&self) -> Option<&str> {
        self.health_path.as_deref().filter(|path| !path.is_empty())
    }

    fn is(&self, instance: &Instance) -> bool {
        self.name == instance.name && self.label.as_deref() == Some(instance.label.as_str())
    }
}

/// Why [`Config::from_toml`] failed.
#[derive(Debug)]
pub enum ConfigError {
    /// The text isn't valid TOML, or a value has the wrong type.
    Toml(toml::de::Error),
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Toml(e) => write!(f, "invalid ashurbanipal config: {e}"),
        }
    }
}

impl std::error::Error for ConfigError {}

impl Config {
    /// Reads a config from TOML text with these fields at its top level.
    /// Missing keys take their defaults and unknown keys are ignored.
    pub fn from_toml(toml_str: &str) -> Result<Self, ConfigError> {
        toml::from_str(toml_str).map_err(ConfigError::Toml)
    }

    /// Whether the viewer is on.
    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// What `/api/siblings` reports. Adapters build it once, at router
    /// construction.
    pub fn siblings_view(&self) -> SiblingsView {
        let mut warnings = Vec::new();
        let instance = match &self.instance {
            Some(i) if i.name.is_empty() || i.label.is_empty() => {
                warnings.push("instance needs a non-empty name and label; ignored".into());
                None
            }
            other => other.clone(),
        };
        let mut seen = std::collections::HashMap::new();
        let siblings = self
            .siblings
            .iter()
            .map(|sibling| {
                let mut sibling = sibling.clone();
                if sibling.label.as_deref() == Some("") {
                    warnings.push(format!(
                        "sibling {:?} has an empty label; treated as unlabelled",
                        sibling.name
                    ));
                    sibling.label = None;
                }
                let copies = seen
                    .entry((sibling.name.clone(), sibling.label.clone()))
                    .or_insert(0);
                *copies += 1;
                if *copies == 2 {
                    warnings.push(match &sibling.label {
                        Some(label) => format!(
                            "two siblings share the name {:?} and the label {label:?}",
                            sibling.name
                        ),
                        None => format!(
                            "two siblings share the name {:?} and no label",
                            sibling.name
                        ),
                    });
                }
                sibling
            })
            .collect();
        SiblingsView {
            instance,
            siblings,
            warnings,
        }
    }
}

/// The sibling config after `spec/protocol.md` §5.6's corrections, which
/// never reject it: each correction is reported in `warnings` instead.
#[derive(Debug, Clone, Default)]
pub struct SiblingsView {
    pub instance: Option<Instance>,
    pub siblings: Vec<Sibling>,
    pub warnings: Vec<String>,
}

impl SiblingsView {
    /// Whether `sibling` is this instance's own entry, which is reported
    /// healthy without a health check: it is serving the response.
    pub fn is_instance(&self, sibling: &Sibling) -> bool {
        self.instance.as_ref().is_some_and(|i| sibling.is(i))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_by_default() {
        assert!(!Config::default().is_enabled());
        assert!(!Config::default().disable_page_compression);
    }

    #[test]
    fn disabled_when_config_absent() {
        // Absent config stays disabled (`spec/protocol.md` §4).
        let config = Config::from_toml("").unwrap();
        assert!(!config.is_enabled());
    }

    #[test]
    fn enabled_when_explicitly_set() {
        let config = Config::from_toml("enabled = true").unwrap();
        assert!(config.is_enabled());
    }

    #[test]
    fn parses_full_config() {
        let config = Config::from_toml(
            r#"
            enabled = true
            disable_page_compression = true

            [limits]
            default_page_size = 25
            max_page_size = 50
            query_timeout_secs = 3

            [[siblings]]
            name = "billing"
            base_url = "https://billing.internal.vpn/__ashurbanipal"
            health_path = "/health"
            "#,
        )
        .unwrap();
        assert!(config.is_enabled());
        assert!(config.disable_page_compression);
        assert_eq!(config.limits.max_page_size, 50);
        assert_eq!(config.siblings.len(), 1);
    }

    #[test]
    fn zero_query_timeout_falls_back_to_the_default() {
        let limits = Limits {
            query_timeout_secs: 0,
            ..Limits::default()
        };
        assert_eq!(limits.effective_query_timeout_secs(), 5);
        let limits = Limits {
            query_timeout_secs: 9,
            ..Limits::default()
        };
        assert_eq!(limits.effective_query_timeout_secs(), 9);
    }

    #[test]
    fn defaults_applied() {
        let config = Config::from_toml("enabled = true").unwrap();
        assert_eq!(config.limits.default_page_size, 50);
        assert_eq!(config.limits.max_page_size, 100);
        assert_eq!(config.limits.query_timeout_secs, 5);
        assert!(config.siblings.is_empty());
        assert!(config.instance.is_none());
    }

    const LABELLED: &str = r#"
        [instance]
        name = "orders"
        label = "dev"

        [[siblings]]
        name = "orders"
        label = "dev"
        base_url = "http://orders-dev/__ashurbanipal"
        health_path = "/health"

        [[siblings]]
        name = "orders"
        label = "int"
        base_url = "http://orders-int/__ashurbanipal"
        health_path = "/health"

        [[siblings]]
        name = "billing"
        base_url = "http://billing/__ashurbanipal"
        health_path = "/health"
    "#;

    #[test]
    fn parses_instance_and_labels() {
        let config = Config::from_toml(LABELLED).unwrap();
        assert_eq!(
            config.instance,
            Some(Instance {
                name: "orders".into(),
                label: "dev".into()
            })
        );
        assert_eq!(config.siblings[1].label.as_deref(), Some("int"));
        assert_eq!(config.siblings[2].label, None);
        assert!(config.siblings_view().warnings.is_empty());
    }

    #[test]
    fn only_the_matching_name_and_label_is_this_instance() {
        let view = Config::from_toml(LABELLED).unwrap().siblings_view();
        let mine: Vec<_> = view.siblings.iter().map(|s| view.is_instance(s)).collect();
        assert_eq!(mine, [true, false, false]);
    }

    #[test]
    fn nothing_is_this_instance_without_an_instance() {
        let view = Config::from_toml(&LABELLED.replace("[instance]", "[unused]"))
            .unwrap()
            .siblings_view();
        assert!(!view.siblings.iter().any(|s| view.is_instance(s)));
    }

    #[test]
    fn instance_with_an_empty_label_is_ignored_with_a_warning() {
        let mut config = Config::from_toml(LABELLED).unwrap();
        config.instance.as_mut().unwrap().label.clear();
        let view = config.siblings_view();
        assert_eq!(view.instance, None);
        assert_eq!(
            view.warnings,
            ["instance needs a non-empty name and label; ignored"]
        );
    }

    #[test]
    fn instance_missing_a_label_does_not_parse() {
        assert!(Config::from_toml("[instance]\nname = \"orders\"").is_err());
    }

    #[test]
    fn empty_sibling_label_is_unlabelled_with_a_warning() {
        let view = Config::from_toml(&LABELLED.replace("label = \"int\"", "label = \"\""))
            .unwrap()
            .siblings_view();
        assert_eq!(view.siblings[1].label, None);
        assert_eq!(
            view.warnings,
            ["sibling \"orders\" has an empty label; treated as unlabelled"]
        );
    }

    #[test]
    fn duplicates_are_all_kept_with_one_warning() {
        let mut config =
            Config::from_toml(&LABELLED.replace("label = \"int\"", "label = \"dev\"")).unwrap();
        config.siblings.push(config.siblings[2].clone());
        config.siblings.push(config.siblings[2].clone());
        let view = config.siblings_view();
        assert_eq!(view.siblings.len(), 5);
        assert_eq!(
            view.warnings,
            [
                "two siblings share the name \"orders\" and the label \"dev\"",
                "two siblings share the name \"billing\" and no label",
            ]
        );
    }
}
