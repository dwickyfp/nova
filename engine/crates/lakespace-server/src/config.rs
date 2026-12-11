//! Settings, read once from the environment at start.
//!
//! Every upstream is a plain `http://host:port` address on the private
//! network. The front door holds no credential: the application roles keep
//! their own authentication during BR0 (backend roadmap, "Transition").

use std::net::SocketAddr;
use std::time::Duration;

use crate::routes::Upstream;

/// An upstream address: a DNS name (resolved again every
/// [`Config::resolve_interval`], so replicas added with `--scale` join) or an
/// IP address, and a port.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    /// Host name or IP address.
    pub host: String,
    /// TCP port.
    pub port: u16,
}

impl Target {
    /// Parses `http://host:port` (a trailing `/` is allowed; nothing else).
    pub fn parse(value: &str) -> Result<Self, String> {
        let rest = value
            .strip_prefix("http://")
            .ok_or_else(|| format!("{value}: only http:// upstreams are supported"))?;
        let rest = rest.strip_suffix('/').unwrap_or(rest);
        if rest.contains(['/', '?', '#', '@']) {
            return Err(format!("{value}: give only http://host:port"));
        }
        let (host, port) = if let Some(bracketed) = rest.strip_prefix('[') {
            let (host, port) = bracketed
                .split_once("]:")
                .ok_or_else(|| format!("{value}: missing port"))?;
            (host, port)
        } else {
            rest.rsplit_once(':')
                .ok_or_else(|| format!("{value}: missing port"))?
        };
        if host.is_empty() {
            return Err(format!("{value}: missing host"));
        }
        let port = port
            .parse::<u16>()
            .map_err(|_| format!("{value}: invalid port"))?;
        Ok(Target {
            host: host.to_owned(),
            port,
        })
    }
}

/// The front door's settings.
#[derive(Clone, Debug)]
pub struct Config {
    /// Public listener (HTTP/1.1 and h2c from the TLS edge).
    pub listen: SocketAddr,
    /// Health listener: `/healthz` only, never published.
    pub health_listen: SocketAddr,
    /// The frontend image.
    pub frontend: Target,
    /// The web role.
    pub web: Target,
    /// The query role.
    pub query: Target,
    /// The web role for session-affine runs (usually the same service as
    /// `web`).
    pub execution: Target,
    /// Connection attempt limit per upstream address.
    pub connect_timeout: Duration,
    /// Longest wait for an upstream's response headers.
    pub response_timeout: Duration,
    /// How often an upstream host name is resolved again.
    pub resolve_interval: Duration,
    /// Longest drain after SIGTERM before open requests are dropped.
    pub drain_timeout: Duration,
}

impl Config {
    /// The target of one role.
    pub fn target(&self, upstream: Option<Upstream>) -> &Target {
        match upstream {
            None => &self.frontend,
            Some(Upstream::Web) => &self.web,
            Some(Upstream::Query) => &self.query,
            Some(Upstream::Execution) => &self.execution,
        }
    }

    /// Reads `LAKESPACE_SERVER_*` through `get` (the environment in `main`).
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let required = |name: &str| {
            get(name)
                .filter(|v| !v.trim().is_empty())
                .ok_or_else(|| format!("{name} is required"))
        };
        let address = |name: &str, default: &str| -> Result<SocketAddr, String> {
            let value = get(name).unwrap_or_else(|| default.to_owned());
            value
                .parse()
                .map_err(|_| format!("{name}: {value} is not an address"))
        };
        let seconds = |name: &str, default: u64| -> Result<Duration, String> {
            match get(name) {
                None => Ok(Duration::from_secs(default)),
                Some(v) => v
                    .parse::<u64>()
                    .ok()
                    .filter(|s| *s > 0)
                    .map(Duration::from_secs)
                    .ok_or_else(|| format!("{name}: {v} is not a positive number of seconds")),
            }
        };
        let web = Target::parse(&required("LAKESPACE_SERVER_WEB_URL")?)?;
        let execution = match get("LAKESPACE_SERVER_EXECUTION_URL") {
            Some(v) if !v.trim().is_empty() => Target::parse(&v)?,
            _ => web.clone(),
        };
        Ok(Config {
            listen: address("LAKESPACE_SERVER_LISTEN", "0.0.0.0:8000")?,
            health_listen: address("LAKESPACE_SERVER_HEALTH_LISTEN", "0.0.0.0:8080")?,
            frontend: Target::parse(&required("LAKESPACE_SERVER_FRONTEND_URL")?)?,
            query: Target::parse(&required("LAKESPACE_SERVER_QUERY_URL")?)?,
            web,
            execution,
            connect_timeout: seconds("LAKESPACE_SERVER_CONNECT_TIMEOUT_SECONDS", 5)?,
            response_timeout: seconds("LAKESPACE_SERVER_RESPONSE_TIMEOUT_SECONDS", 3600)?,
            resolve_interval: seconds("LAKESPACE_SERVER_RESOLVE_INTERVAL_SECONDS", 10)?,
            drain_timeout: seconds("LAKESPACE_SERVER_DRAIN_TIMEOUT_SECONDS", 25)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn targets_are_host_and_port_only() {
        assert_eq!(
            Target::parse("http://lakespace-web:8000/").unwrap(),
            Target {
                host: "lakespace-web".into(),
                port: 8000
            }
        );
        assert_eq!(Target::parse("http://[::1]:9").unwrap().host, "::1");
        assert!(Target::parse("https://x:1").is_err());
        assert!(Target::parse("http://x").is_err());
        assert!(Target::parse("http://x:1/api").is_err());
        assert!(Target::parse("http://user@x:1").is_err());
        assert!(Target::parse("http://:1").is_err());
    }

    #[test]
    fn execution_defaults_to_web_and_required_settings_fail_closed() {
        let env: HashMap<&str, &str> = [
            ("LAKESPACE_SERVER_FRONTEND_URL", "http://fe:8080"),
            ("LAKESPACE_SERVER_WEB_URL", "http://web:8000"),
            ("LAKESPACE_SERVER_QUERY_URL", "http://query:8000"),
        ]
        .into();
        let config = Config::from_lookup(|k| env.get(k).map(|v| v.to_string())).unwrap();
        assert_eq!(config.execution, config.web);
        assert_eq!(config.response_timeout, Duration::from_secs(3600));
        let missing = Config::from_lookup(|k| {
            (k != "LAKESPACE_SERVER_QUERY_URL")
                .then(|| env.get(k).map(|v| v.to_string()))
                .flatten()
        });
        assert!(missing.unwrap_err().contains("LAKESPACE_SERVER_QUERY_URL"));
        let zero = Config::from_lookup(|k| {
            if k == "LAKESPACE_SERVER_CONNECT_TIMEOUT_SECONDS" {
                Some("0".into())
            } else {
                env.get(k).map(|v| v.to_string())
            }
        });
        assert!(zero.is_err());
    }
}
