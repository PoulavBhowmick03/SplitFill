//! Agent identity seam.
//!
//! The gateway never links ENS code. A payer may claim a name; an
//! `AgentIdentity` says whether that claim is verified. Dev mode uses
//! `NoIdentity`. Demo mode calls the `ens/` service over HTTP (`HttpIdentity`);
//! the wire contract is in `docs/ens-identity.md`.

use std::{future::Future, pin::Pin, time::Duration};

use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// A payer-supplied name that has not been checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NameClaim {
    pub name: String,
    /// Payer wallet, `0x` plus 40 hex digits.
    pub account: String,
    /// Chain the payer pays from, for example 84532. The verifier reads the
    /// name's ENSIP-28 listing and consent for this chain from ENS itself.
    pub account_chain_id: u64,
}

#[derive(Debug, Error)]
pub enum IdentityError {
    #[error("identity service unavailable: {0}")]
    Unavailable(String),
}

pub type Verification<'a> =
    Pin<Box<dyn Future<Output = Result<Option<String>, IdentityError>> + Send + 'a>>;

/// Returns `Ok(Some(name))` only when the claim is verified. An unverified or
/// invalid claim is `Ok(None)`, so a bad proof never blocks a paid read.
pub trait AgentIdentity: Send + Sync {
    fn verify<'a>(&'a self, claim: &'a NameClaim) -> Verification<'a>;
}

/// Dev mode: no claim is ever verified.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoIdentity;

impl AgentIdentity for NoIdentity {
    fn verify<'a>(&'a self, _claim: &'a NameClaim) -> Verification<'a> {
        Box::pin(async { Ok(None) })
    }
}

/// Demo mode: delegates ENSIP-28 verification to the `ens/` HTTP service.
#[derive(Debug, Clone)]
pub struct HttpIdentity {
    client: Client,
    verify_url: Url,
}

#[derive(Serialize)]
struct VerifyRequest<'a> {
    name: &'a str,
    account: &'a str,
    #[serde(rename = "accountChainId")]
    account_chain_id: u64,
}

#[derive(Deserialize)]
struct VerifyResponse {
    verified: bool,
    name: Option<String>,
}

impl HttpIdentity {
    pub fn new(base_url: Url) -> Result<Self, IdentityError> {
        let verify_url = base_url
            .join("verify")
            .map_err(|error| IdentityError::Unavailable(error.to_string()))?;
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(3))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .map_err(|error| IdentityError::Unavailable(error.to_string()))?;
        Ok(Self { client, verify_url })
    }
}

impl AgentIdentity for HttpIdentity {
    fn verify<'a>(&'a self, claim: &'a NameClaim) -> Verification<'a> {
        Box::pin(async move {
            let response = self
                .client
                .post(self.verify_url.clone())
                .json(&VerifyRequest {
                    name: &claim.name,
                    account: &claim.account,
                    account_chain_id: claim.account_chain_id,
                })
                .send()
                .await
                .map_err(|error| IdentityError::Unavailable(error.to_string()))?;
            if !response.status().is_success() {
                return Err(IdentityError::Unavailable(format!(
                    "HTTP {}",
                    response.status()
                )));
            }
            let payload: VerifyResponse = response
                .json()
                .await
                .map_err(|error| IdentityError::Unavailable(error.to_string()))?;
            if payload.verified {
                Ok(Some(payload.name.unwrap_or_else(|| claim.name.clone())))
            } else {
                Ok(None)
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, http::StatusCode, routing::post};
    use serde_json::json;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn no_identity_never_verifies() {
        let claim = NameClaim {
            name: "reader-1.splitfill.eth".into(),
            account: format!("0x{}", "11".repeat(20)),
            account_chain_id: 84532,
        };
        let verifier: &dyn AgentIdentity = &NoIdentity;
        assert_eq!(verifier.verify(&claim).await.unwrap(), None);
    }

    #[tokio::test]
    async fn http_identity_handles_verified_rejected_and_unavailable() {
        let app = Router::new().route(
            "/verify",
            post(|Json(body): Json<serde_json::Value>| async move {
                if body["accountChainId"] != 84532 || body.get("proof").is_some() {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"error": "unexpected wire shape"})),
                    );
                }
                match body["name"].as_str() {
                    Some("good.splitfill.eth") => (
                        StatusCode::OK,
                        Json(json!({"verified": true, "name": "good.splitfill.eth"})),
                    ),
                    Some("bad.splitfill.eth") => (
                        StatusCode::OK,
                        Json(json!({"verified": false, "reason": "bad_signature"})),
                    ),
                    _ => (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(json!({"error": "down"})),
                    ),
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let verifier = HttpIdentity::new(Url::parse(&format!("http://{addr}/")).unwrap()).unwrap();
        let account = format!("0x{}", "11".repeat(20));
        assert_eq!(
            verifier
                .verify(&NameClaim {
                    name: "good.splitfill.eth".into(),
                    account: account.clone(),
                    account_chain_id: 84532,
                })
                .await
                .unwrap(),
            Some("good.splitfill.eth".into())
        );
        assert_eq!(
            verifier
                .verify(&NameClaim {
                    name: "bad.splitfill.eth".into(),
                    account: account.clone(),
                    account_chain_id: 84532,
                })
                .await
                .unwrap(),
            None
        );
        assert!(matches!(
            verifier
                .verify(&NameClaim {
                    name: "err.splitfill.eth".into(),
                    account,
                    account_chain_id: 84532,
                })
                .await,
            Err(IdentityError::Unavailable(_))
        ));
    }
}
