//! Where a request goes: the frontend image, one application role, or nowhere.
//!
//! The rules match the production edge (`deploy/production/compose.yaml`) and
//! the route manifest (`routes.json`, written by
//! `backend/scripts/generate_route_manifest.py`). The tests compare this
//! classifier with every route in the manifest, so the Python and Rust copies of
//! a rule change together.

/// An application role behind the front door.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Upstream {
    /// The web role: every API route not listed below.
    Web,
    /// The query role: query and ML routes and the dataset reads.
    Query,
    /// The web role, one process per session: assistant, agent and
    /// intelligence action runs keep consent and cancel state in the process
    /// that runs them.
    Execution,
}

impl Upstream {
    /// The name used in the manifest and in logs.
    pub fn name(self) -> &'static str {
        match self {
            Upstream::Web => "web",
            Upstream::Query => "query",
            Upstream::Execution => "execution",
        }
    }
}

/// The destination of one request path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Destination {
    /// The single-page app (frontend image).
    Frontend,
    /// A public application route on this role.
    Api(Upstream),
    /// An application path that stays on the internal network: answered 404
    /// here and never forwarded.
    Private,
}

/// The destination of `path` (the request path without its query string).
pub fn classify(path: &str) -> Destination {
    let Some(api) = path.strip_prefix("/api/") else {
        return Destination::Frontend;
    };
    if api.starts_with("v1/internal/") {
        return Destination::Private;
    }
    let Some(v1) = api.strip_prefix("v1/") else {
        return Destination::Api(Upstream::Web);
    };
    if segment_prefix(v1, "query") || segment_prefix(v1, "ml") || dataset_read(v1) {
        return Destination::Api(Upstream::Query);
    }
    if segment_prefix(v1, "assistant")
        || segment_prefix(v1, "agents")
        || segment_prefix(v1, "intelligence/actions")
    {
        return Destination::Api(Upstream::Execution);
    }
    Destination::Api(Upstream::Web)
}

/// The manifest's `(visibility, upstream)` pair for a path that reaches the
/// application. A path that only the frontend serves has no application
/// route: the application's own management paths (`/health`, `/metrics`,
/// `/docs`) are private for that reason.
pub fn manifest_class(path: &str) -> (&'static str, &'static str) {
    match classify(path) {
        Destination::Api(upstream) => ("public", upstream.name()),
        Destination::Frontend | Destination::Private => ("private", "none"),
    }
}

/// `rest` is `name` or starts with `name/` (nginx's `(name)(/|$)`).
fn segment_prefix(rest: &str, name: &str) -> bool {
    rest.strip_prefix(name)
        .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
}

/// `viz/datasets/inspect` or `viz/datasets/<uuid>/(preview|query)`, with an
/// optional trailing slash.
fn dataset_read(v1: &str) -> bool {
    let Some(rest) = v1.strip_prefix("viz/datasets/") else {
        return false;
    };
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    if rest == "inspect" {
        return true;
    }
    let Some((id, action)) = rest.split_once('/') else {
        return false;
    };
    id.len() == 36
        && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        && matches!(action, "preview" | "query")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_outside_the_api_go_to_the_frontend() {
        assert_eq!(classify("/"), Destination::Frontend);
        assert_eq!(classify("/health"), Destination::Frontend);
        assert_eq!(classify("/api"), Destination::Frontend);
        assert_eq!(classify("/assets/app.js"), Destination::Frontend);
    }

    #[test]
    fn internal_routes_are_private() {
        assert_eq!(
            classify("/api/v1/internal/llm/complete"),
            Destination::Private
        );
        assert_eq!(
            classify("/api/v1/internal-ish"),
            Destination::Api(Upstream::Web)
        );
    }

    #[test]
    fn query_and_execution_roles_match_whole_segments() {
        assert_eq!(classify("/api/v1/query"), Destination::Api(Upstream::Query));
        assert_eq!(
            classify("/api/v1/query/execute"),
            Destination::Api(Upstream::Query)
        );
        assert_eq!(classify("/api/v1/queryx"), Destination::Api(Upstream::Web));
        assert_eq!(classify("/api/v1/ml/x"), Destination::Api(Upstream::Query));
        assert_eq!(
            classify("/api/v1/agents"),
            Destination::Api(Upstream::Execution)
        );
        assert_eq!(
            classify("/api/v1/intelligence/actions/7"),
            Destination::Api(Upstream::Execution)
        );
        assert_eq!(
            classify("/api/v1/intelligence/action"),
            Destination::Api(Upstream::Web)
        );
    }

    #[test]
    fn dataset_reads_need_an_id_shaped_like_a_uuid() {
        let id = "00000000-0000-4000-8000-000000000000";
        assert_eq!(
            classify("/api/v1/viz/datasets/inspect/"),
            Destination::Api(Upstream::Query)
        );
        assert_eq!(
            classify(&format!("/api/v1/viz/datasets/{id}/query")),
            Destination::Api(Upstream::Query)
        );
        assert_eq!(
            classify(&format!("/api/v1/viz/datasets/{id}")),
            Destination::Api(Upstream::Web)
        );
        assert_eq!(
            classify("/api/v1/viz/datasets/short/preview"),
            Destination::Api(Upstream::Web)
        );
    }
}
