//! The one way anything leaves the machine: a JSON POST. Behind a trait so the tests can
//! stand in for the server.

use std::time::Duration;

pub struct Reply {
    pub status: u16,
    pub body: String,
    /// The Retry-After header as the server sent it, if it sent one.
    pub retry_after: Option<String>,
}

impl Reply {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// What a reply that is not a yes says, in words for the operator.
    pub fn refusal(&self) -> String {
        match self.status {
            404 => "the server does not offer this yet".to_string(),
            status => match self.why() {
                Some(why) => format!("the server answered {status} ({why})"),
                None => format!("the server answered {status}"),
            },
        }
    }

    /// After a 429, how many seconds the server asked to be left alone: Retry-After as a whole
    /// number of seconds. `None` for any other reply, and for a header missing or in any other
    /// form, in which case the usual wait applies.
    pub fn wait_s(&self) -> Option<u64> {
        if self.status != 429 {
            return None;
        }
        self.retry_after.as_deref()?.trim().parse().ok()
    }

    /// The server's own reason for a refusal, when it gave one: plain text, kept short.
    fn why(&self) -> Option<String> {
        let json: serde_json::Value = serde_json::from_str(&self.body).ok()?;
        let why: String = json.get("why")?.as_str()?.chars().filter(|c| !c.is_control()).take(160).collect();
        (!why.is_empty()).then_some(why)
    }
}

/// The only server the install key goes to, and only over HTTPS: it is the credential for a
/// callsign's history (decision 175).
const KEY_HOST: &str = "api.openspotting.org";

/// Whether a request to `url` may carry the install key: HTTPS, and the host exactly
/// `KEY_HOST`, with no port or user name beside it.
pub fn key_may_go_to(url: &str) -> bool {
    let Ok(uri) = url.parse::<ureq::http::Uri>() else { return false };
    uri.scheme_str() == Some("https") && uri.authority().is_some_and(|a| a.as_str().eq_ignore_ascii_case(KEY_HOST))
}

pub trait Http: Send + Sync {
    /// `Err` means no reply at all: no network, no such host, a timeout.
    fn post_json(&self, url: &str, body: &str) -> Result<Reply, String>;
    /// A gzip file as the body: one part of the history upload, with this install's key.
    fn post_gzip(&self, url: &str, key: &str, body: &[u8]) -> Result<Reply, String>;
}

pub struct Ureq(ureq::Agent);

impl Default for Ureq {
    fn default() -> Self {
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .user_agent(crate::core::APP)
            .build();
        Ureq(config.into())
    }
}

impl Http for Ureq {
    fn post_json(&self, url: &str, body: &str) -> Result<Reply, String> {
        reply(self.0.post(url).header("content-type", "application/json").send(body))
    }

    fn post_gzip(&self, url: &str, key: &str, body: &[u8]) -> Result<Reply, String> {
        // No redirect is followed: the key would go wherever it pointed. The redirect comes back
        // as the reply, which is not a yes.
        let request = self.0.post(url).config().max_redirects(0).build();
        reply(request.header("content-type", "application/gzip").header("osn-install-key", key).send(body))
    }
}

fn reply(sent: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<Reply, String> {
    let mut response = sent.map_err(|e| e.to_string())?;
    let status = response.status().as_u16();
    let retry_after = response.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(str::to_string);
    let body = response.body_mut().read_to_string().map_err(|e| e.to_string())?;
    Ok(Reply { status, body, retry_after })
}
