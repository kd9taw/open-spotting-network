//! The one way anything leaves the machine: a JSON POST. Behind a trait so the tests can
//! stand in for the server.

use std::time::Duration;

pub struct Reply {
    pub status: u16,
    pub body: String,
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

    /// The server's own reason for a refusal, when it gave one: plain text, kept short.
    fn why(&self) -> Option<String> {
        let json: serde_json::Value = serde_json::from_str(&self.body).ok()?;
        let why: String = json.get("why")?.as_str()?.chars().filter(|c| !c.is_control()).take(160).collect();
        (!why.is_empty()).then_some(why)
    }
}

pub trait Http: Send + Sync {
    /// `Err` means no reply at all: no network, no such host, a timeout.
    fn post_json(&self, url: &str, body: &str) -> Result<Reply, String>;
}

pub struct Ureq(ureq::Agent);

impl Default for Ureq {
    fn default() -> Self {
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .user_agent(concat!("osn-companion/", env!("CARGO_PKG_VERSION")))
            .build();
        Ureq(config.into())
    }
}

impl Http for Ureq {
    fn post_json(&self, url: &str, body: &str) -> Result<Reply, String> {
        let mut response = self.0.post(url).header("content-type", "application/json").send(body).map_err(|e| e.to_string())?;
        let status = response.status().as_u16();
        let body = response.body_mut().read_to_string().map_err(|e| e.to_string())?;
        Ok(Reply { status, body })
    }
}
