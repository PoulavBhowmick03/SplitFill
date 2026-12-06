//! `POST /v1/pools`: a buyer publishes a public document it wants to ask about.
//!
//! Publishing is a by-product of the first read. The publisher pays a small fee that
//! covers registration gas, signs that the text is public, and then buys its own read
//! as reader 1 at the full prefill price. The fee goes to the operator's `payTo`
//! address and never touches the vault or the rebate math.
//!
//! The gateway holds no signing key. The settlement bridge checks the attestation,
//! settles the fee and sends `register` and `startEpoch` with the operator key. Only
//! then does the gateway add the pool to its catalog.
//!
//! A founder can also publish and read in one payment: `POST /v1/chat/completions` with
//! `splitfill.publish` instead of a pool ID. One authorization of C + fee pays both. The
//! bridge records the read in the vault for C as reader 1, after the pool is open, and
//! the fee stays with the operator.

use std::{
    collections::HashSet,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path as FilePath, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use axum::{
    Json,
    extract::State,
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::Mac;
use reqwest::{Client, Url};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Mutex;

use super::{LibraryEntry, Listing, Market, Publisher, add_listing, catalog_error};
use crate::{
    ApiError, App, Authorization, BoxError, Config, Hmac, QUOTE_TIMEOUT_SECONDS, Sha256,
    bad_request, confirmed_record, digest, document_with_reference, encode, founder_answer,
    hash_pool_id, http_client, identity, parse_url, pending, pricing, read_question, unix_time,
    valid_hex,
};

/// Pasted text only. The gateway never fetches a URL for a publisher.
pub(super) const MAX_DOCUMENT_BYTES: usize = 16 * 1024;
const MAX_SOURCE_BYTES: usize = 200;
/// Room for the founder's question and answer when `POST /v1/pools` does not know them yet.
const READ_RESERVE_TOKENS: u64 = 384;
const MAX_ATTESTATION_SECONDS: u64 = 366 * 24 * 3600;
const RESUME_INTERVAL: Duration = Duration::from_secs(3);
/// About ten minutes. After that the publish waits for a retry or a restart.
const RESUME_ATTEMPTS: u32 = 200;
/// Must match `PUBLISH_STATEMENT` in serving/facilitated_settlement.py.
const STATEMENT: &str = "I confirm this document is public and I may publish it";
const DOMAIN_NAME: &str = "SplitFill Publisher";
const NOTICE: &str = "Nothing checks that this document is public. Anyone can read its full \
                      text through GET /v1/pools/{id}/document, and the pool is labelled \
                      unreviewed with the publisher's address.";

pub(super) struct Publishing {
    fee: u128,
    max: usize,
    interval: u64,
    models: Vec<String>,
    blocklist: Option<PathBuf>,
    public: Url,
    client: Client,
    /// The inference host, with its API key, for `/tokenize`.
    upstream: Client,
    upstream_url: Url,
    /// `SPLITFILL_MAX_MODEL_LEN`, for a host that does not report its own context length.
    max_model_len: Option<u64>,
    identity: Arc<dyn identity::AgentIdentity>,
    /// One publish at a time, so the pool cap and the wallet limit hold.
    store: Mutex<Connection>,
    /// Publishes with a background task finishing them.
    resuming: StdMutex<HashSet<String>>,
}

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| default.into())
}

impl Publishing {
    /// Publishing is off unless `SPLITFILL_PUBLISH_ENABLED=true`.
    pub(super) fn load(template: &Config, path: &FilePath) -> Result<Option<Self>, BoxError> {
        if env_or("SPLITFILL_PUBLISH_ENABLED", "false") != "true" {
            return Ok(None);
        }
        if !template.facilitated {
            return Err("publishing needs facilitated settlement".into());
        }
        let fee: u128 = env_or("SPLITFILL_PUBLISH_FEE", "10000").parse()?;
        let max: usize = env_or("SPLITFILL_PUBLISH_MAX", "50").parse()?;
        let interval: u64 = env_or("SPLITFILL_PUBLISH_INTERVAL_SECONDS", "3600").parse()?;
        if fee == 0 || max == 0 {
            return Err("SPLITFILL_PUBLISH_FEE and SPLITFILL_PUBLISH_MAX must be positive".into());
        }
        let models: Vec<String> = env_or("SPLITFILL_PUBLISH_MODELS", "splitfill-a,splitfill-b")
            .split(',')
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(str::to_owned)
            .collect();
        if models.is_empty() {
            return Err("SPLITFILL_PUBLISH_MODELS must name at least one model".into());
        }
        let blocklist = std::env::var_os("SPLITFILL_PUBLISH_BLOCKLIST").map(PathBuf::from);
        let identity: Arc<dyn identity::AgentIdentity> = match &template.ens_verifier {
            Some(endpoint) => Arc::new(identity::HttpIdentity::new(endpoint.clone())?),
            None => Arc::new(identity::NoIdentity),
        };
        let store = Connection::open(path.join("publish.sqlite3"))?;
        store.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;")?;
        init_store(&store)?;
        Ok(Some(Self {
            fee,
            max,
            interval,
            models,
            blocklist,
            public: parse_url("SPLITFILL_PUBLIC_URL")?,
            client: http_client(None)?,
            upstream: http_client(template.upstream_key.as_deref())?,
            upstream_url: template.upstream.clone(),
            max_model_len: std::env::var("SPLITFILL_MAX_MODEL_LEN")
                .ok()
                .map(|value| value.parse::<u64>())
                .transpose()?
                .filter(|&tokens| tokens > 0),
            identity,
            store: Mutex::new(store),
            resuming: StdMutex::new(HashSet::new()),
        }))
    }

    fn blocked(&self, content_hash: &str) -> Result<bool, ApiError> {
        let Some(path) = &self.blocklist else {
            return Ok(false);
        };
        let text = match fs::read_to_string(path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(catalog_error(error)),
        };
        Ok(blocklist_contains(&text, content_hash))
    }

    pub(super) fn block(&self, content_hash: &str) -> Result<(), ApiError> {
        let path = self
            .blocklist
            .as_ref()
            .ok_or_else(|| bad_request("no publish blocklist is configured"))?;
        if self.blocked(content_hash)? {
            return Ok(());
        }
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(catalog_error)?;
        writeln!(file, "{content_hash}").map_err(catalog_error)?;
        file.sync_all().map_err(catalog_error)
    }

    fn pools_url(&self) -> String {
        format!("{}v1/pools", self.public)
    }
}

fn init_store(store: &Connection) -> rusqlite::Result<()> {
    store.execute_batch(
        "CREATE TABLE IF NOT EXISTS publications (
             key TEXT PRIMARY KEY,
             proof TEXT NOT NULL,
             payer TEXT NOT NULL,
             pool_id TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             status TEXT NOT NULL CHECK (status IN ('pending', 'published', 'failed')),
             job TEXT NOT NULL
         );",
    )
}

/// User-published pools listed now plus publishes in flight must stay under the cap.
fn check_capacity(published: usize, in_flight: usize, max: usize) -> Result<(), ApiError> {
    if published + in_flight >= max {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "this gateway holds its maximum of user-published pools; try again later",
        ));
    }
    Ok(())
}

/// One publish per wallet per interval. Rejected attempts do not count.
fn check_rate(store: &Connection, payer: &str, now: u64, interval: u64) -> Result<(), ApiError> {
    let recent: i64 = store.query_row(
        "SELECT COUNT(*) FROM publications
         WHERE payer = ?1 AND status != 'failed' AND created_at > ?2",
        params![payer, now.saturating_sub(interval) as i64],
        |row| row.get(0),
    )?;
    if recent > 0 {
        return Err(ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            "this wallet published recently; try again later",
        ));
    }
    Ok(())
}

/// The signed fee must be exactly the quoted fee, to `payTo`, under the quoted nonce and expiry.
fn check_fee(
    payment: &Authorization,
    terms: &Value,
    fee: u128,
    pay_to: &str,
) -> Result<(), ApiError> {
    let authorization = &payment.payload["payload"]["authorization"];
    let offered = terms["extra"]["splitfill"]["quoteExpiresAt"].as_u64();
    if payment.payload["accepted"] != *terms
        || Some(payment.valid_before) != offered
        || !terms["extra"]["splitfill"]["noncePrefix"]
            .as_str()
            .is_some_and(|prefix| payment.nonce.starts_with(prefix))
        || authorization["value"].as_str() != Some(fee.to_string().as_str())
        || !authorization["to"]
            .as_str()
            .is_some_and(|to| to.eq_ignore_ascii_case(pay_to))
    {
        return Err(ApiError(
            StatusCode::PAYMENT_REQUIRED,
            "the fee authorization does not match the publish quote",
        ));
    }
    Ok(())
}

/// The attestation must come from the wallet that pays. The bridge then recovers the signer.
fn check_publisher(attestation: Option<Attestation>, payer: &str) -> Result<Attestation, ApiError> {
    let attestation = attestation.ok_or_else(|| {
        bad_request("sign the publisher attestation and send it in X-SplitFill-Attestation")
    })?;
    if !attestation.publisher.eq_ignore_ascii_case(payer) {
        return Err(bad_request(
            "the attestation must be signed by the wallet that pays the fee",
        ));
    }
    Ok(attestation)
}

/// One content hash per line. Blank lines and lines starting with `#` are ignored.
fn blocklist_contains(text: &str, content_hash: &str) -> bool {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .any(|line| line.eq_ignore_ascii_case(content_hash))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PublishRequest {
    document: String,
    model: String,
    #[serde(default)]
    source: Option<String>,
}

/// A short label such as a URL or a citation. Shown as given, never fetched.
fn clean_source(source: Option<String>) -> Result<Option<String>, ApiError> {
    let Some(source) = source else {
        return Ok(None);
    };
    let source = source.trim();
    if source.is_empty() {
        return Ok(None);
    }
    if source.len() > MAX_SOURCE_BYTES || source.chars().any(char::is_control) {
        return Err(bad_request(
            "source must be a single line of at most 200 bytes",
        ));
    }
    Ok(Some(source.to_owned()))
}

/// The publisher's signed statement, sent base64-encoded in `X-SplitFill-Attestation`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Attestation {
    publisher: String,
    content_hash: String,
    expires_at: u64,
    signature: String,
}

impl Attestation {
    /// Checks shape and expiry. The bridge recovers the signer before any fee or gas.
    fn parse(headers: &HeaderMap, content_hash: &str, now: u64) -> Result<Option<Self>, ApiError> {
        let Some(value) = headers.get("x-splitfill-attestation") else {
            return Ok(None);
        };
        let invalid = || bad_request("invalid X-SplitFill-Attestation");
        let bytes = STANDARD
            .decode(value.as_bytes())
            .ok()
            .filter(|bytes| bytes.len() <= 2048)
            .ok_or_else(invalid)?;
        let attestation: Self = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        attestation.check(content_hash, now).map(Some)
    }

    fn check(self, content_hash: &str, now: u64) -> Result<Self, ApiError> {
        if !valid_hex(&self.publisher, 20)
            || !valid_hex(&self.signature, 65)
            || !self.content_hash.eq_ignore_ascii_case(content_hash)
        {
            return Err(bad_request(
                "the attestation must name this document's content hash",
            ));
        }
        if self.expires_at <= now || self.expires_at > now.saturating_add(MAX_ATTESTATION_SECONDS) {
            return Err(bad_request(
                "the attestation must expire in the future and within one year",
            ));
        }
        Ok(self)
    }

    fn wire(&self) -> Value {
        json!({
            "publisher": self.publisher,
            "contentHash": self.content_hash,
            "expiresAt": self.expires_at,
            "signature": self.signature,
        })
    }
}

/// The EIP-712 attestation, as the bridge verifies it, with the publisher's fields open.
fn attestation_template(config: &Config, content_hash: &str) -> Value {
    let chain_id: u64 = config
        .network
        .strip_prefix("eip155:")
        .and_then(|chain| chain.parse().ok())
        .unwrap_or_default();
    json!({
        "header": "X-SplitFill-Attestation",
        "encoding": "base64 of JSON {publisher, contentHash, expiresAt, signature}",
        "max_validity_seconds": MAX_ATTESTATION_SECONDS,
        "typed_data": {
            "domain": {"name": DOMAIN_NAME, "version": "1", "chainId": chain_id},
            "types": {"Publish": [
                {"name": "statement", "type": "string"},
                {"name": "contentHash", "type": "bytes32"},
                {"name": "publisher", "type": "address"},
                {"name": "expiresAt", "type": "uint256"},
            ]},
            "primaryType": "Publish",
            "message": {
                "statement": STATEMENT,
                "contentHash": content_hash,
                "publisher": null,
                "expiresAt": null,
            },
        },
    })
}

#[derive(Debug)]
struct Document {
    id: String,
    content_hash: String,
    model: String,
    text: String,
    source: Option<String>,
}

impl Document {
    fn from_request(request: PublishRequest, models: &[String]) -> Result<Self, ApiError> {
        // Same canonical form as the SDK and market_operator.py: trim outer whitespace.
        let text = request.document.trim();
        if text.is_empty() || text.len() > MAX_DOCUMENT_BYTES {
            return Err(bad_request(
                "document must be 1 to 16384 bytes of pasted text after trimming",
            ));
        }
        if !models.contains(&request.model) {
            return Err(bad_request(
                "model is not on this gateway's publish allowlist",
            ));
        }
        let id = hash_pool_id(&request.model, text).map_err(catalog_error)?;
        Ok(Self {
            id: format!("0x{}", hex::encode(id)),
            content_hash: format!("0x{}", digest(text.as_bytes())),
            model: request.model,
            text: text.to_owned(),
            source: clean_source(request.source)?,
        })
    }
}

fn fee_terms(
    config: &Config,
    publishing: &Publishing,
    document: &Document,
    deadline: u64,
) -> Result<Value, ApiError> {
    publish_terms(config, publishing, document, deadline, false)
}

/// The fee alone (kind "publish"), or with `with_read` one payment of C + fee for the
/// fee and the founder's read as reader 1 (kind "publish_read"). The two parts are
/// separate fields, so a client can check both before it signs the total.
fn publish_terms(
    config: &Config,
    publishing: &Publishing,
    document: &Document,
    deadline: u64,
    with_read: bool,
) -> Result<Value, ApiError> {
    let cost = config.pool.cost;
    let scope = if with_read {
        format!(
            "splitfill-publish-read:{}:{cost}:{}:{deadline}",
            document.id, publishing.fee
        )
    } else {
        format!(
            "splitfill-publish:{}:{}:{deadline}",
            document.id, publishing.fee
        )
    };
    let mut mac =
        Hmac::<Sha256>::new_from_slice(config.salt_secret.as_bytes()).map_err(|_| pending())?;
    mac.update(scope.as_bytes());
    let tag = hex::encode(mac.finalize().into_bytes());
    let amount = if with_read {
        cost + publishing.fee
    } else {
        publishing.fee
    };
    let mut terms = json!({
        "scheme": "exact",
        "network": config.network,
        "amount": amount.to_string(),
        "asset": config.asset,
        "payTo": config.pay_to,
        "maxTimeoutSeconds": QUOTE_TIMEOUT_SECONDS,
        "extra": {
            "name": config.token_name,
            "version": config.token_version,
            "assetTransferMethod": "eip3009",
            "splitfill": {
                "kind": "publish",
                "poolId": document.id,
                "contentHash": document.content_hash,
                "model": document.model,
                "noncePrefix": format!("0x{}", &tag[..32]),
                "quoteExpiresAt": deadline,
            },
        },
    });
    if with_read {
        let splitfill = &mut terms["extra"]["splitfill"];
        splitfill["kind"] = json!("publish_read");
        splitfill["index"] = json!("1");
        splitfill["cost"] = json!(cost.to_string());
        splitfill["fee"] = json!(publishing.fee.to_string());
        splitfill["vault"] = json!(config.vault);
    }
    Ok(terms)
}

#[derive(Deserialize)]
struct Tokenized {
    #[serde(default)]
    tokens: Vec<u32>,
    count: Option<u64>,
    max_model_len: Option<u64>,
}

/// The prompt length the inference host counts for this document and question: the same
/// messages a read sends, with a placeholder request reference.
async fn prompt_tokens(
    publishing: &Publishing,
    document: &Document,
    question: &str,
) -> Result<(u64, Option<u64>), BoxError> {
    let response: Tokenized = publishing
        .upstream
        .post(publishing.upstream_url.join("tokenize")?)
        .timeout(Duration::from_secs(10))
        .json(&json!({
            "model": document.model,
            "messages": [
                {"role": "system", "content": document_with_reference(&document.text, &"0".repeat(64))},
                {"role": "user", "content": question},
            ],
        }))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let count = response.count.unwrap_or(response.tokens.len() as u64);
    Ok((count, response.max_model_len))
}

/// The answer when a document, a question and the answer do not fit the model's context.
fn check_fit(tokens: u64, reserve: u64, max_model_len: Option<u64>) -> Option<Response> {
    let limit = max_model_len?;
    if tokens.saturating_add(reserve) <= limit {
        return None;
    }
    Some(reply(
        StatusCode::PAYLOAD_TOO_LARGE,
        json!({
            "error": "this document is too long for the model: publish one section of it",
            "prompt_tokens": tokens,
            "reserved_tokens": reserve,
            "max_model_len": limit,
            "charged": false,
        }),
    ))
}

/// Ask the inference host whether the document fits before any fee is quoted or settled.
/// A document the model cannot read must never become a paid pool, so this fails closed.
/// With `question` unknown (`POST /v1/pools`) it reserves room for one.
async fn fits(
    publishing: &Publishing,
    document: &Document,
    question: Option<&str>,
    max_tokens: u64,
) -> Result<Option<Response>, ApiError> {
    let (tokens, reported) = prompt_tokens(publishing, document, question.unwrap_or(""))
        .await
        .map_err(|error| {
            tracing::warn!(%error, "tokenize failed");
            ApiError(
                StatusCode::BAD_GATEWAY,
                "could not check the document length with the inference host; nothing was charged",
            )
        })?;
    let reserve = if question.is_some() {
        max_tokens
    } else {
        READ_RESERVE_TOKENS
    };
    Ok(check_fit(
        tokens,
        reserve,
        publishing.max_model_len.or(reported),
    ))
}

/// The EIP or ERC number a publisher's source names, such as
/// https://eips.ethereum.org/EIPS/eip-7702, a GitHub or raw link to `EIPS/eip-7702.md`
/// or `ERCS/erc-20.md` in the ethereum repositories, or a bare `EIP-7702` label.
fn spec_number(source: &str) -> Option<u32> {
    let text = source.trim().to_ascii_lowercase();
    let number = |tail: &str| -> Option<u32> {
        let digits = tail
            .trim_end_matches('/')
            .trim_end_matches(".md")
            .trim_end_matches(".html");
        (!digits.is_empty() && digits.len() <= 9 && digits.bytes().all(|b| b.is_ascii_digit()))
            .then(|| digits.parse().ok())
            .flatten()
            .filter(|&n| n > 0)
    };
    for label in ["eip-", "erc-", "eip ", "erc ", "eip", "erc"] {
        if let Some(tail) = text.strip_prefix(label)
            && let Some(found) = number(tail)
        {
            return Some(found);
        }
    }
    let path = text
        .strip_prefix("https://")
        .or_else(|| text.strip_prefix("http://"))?;
    let path = path.split(['?', '#']).next()?;
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    let file = |folder: &str, name: &str| -> Option<u32> {
        let prefix = if folder == "eips" { "eip-" } else { "erc-" };
        (matches!(folder, "eips" | "ercs")).then_some(())?;
        number(name.strip_prefix(prefix)?)
    };
    match parts.as_slice() {
        ["eips.ethereum.org", folder, name] | ["ercs.ethereum.org", folder, name] => {
            file(folder, name)
        }
        ["github.com", "ethereum", repo, "blob", _, folder, name]
        | [
            "raw.githubusercontent.com",
            "ethereum",
            repo,
            _,
            folder,
            name,
        ] if matches!(*repo, "eips" | "ercs") => file(folder, name),
        _ => None,
    }
}

/// The number in a pasted spec's front matter (`---` then `eip: 7702`).
fn front_matter_number(text: &str) -> Option<u32> {
    let rest = text.strip_prefix("---\n")?;
    let front = &rest[..rest.find("\n---")?];
    front.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        (key.trim() == "eip").then(|| value.trim().parse().ok())?
    })
}

/// When a publisher sends a spec the operator already serves as library section pools,
/// answer 409 with those pools before any quote or fee. A slightly different copy would
/// split the readers of one spec across pools, and the library copy is reviewed.
async fn library_redirect(market: &Market, document: &Document) -> Option<Response> {
    let number = document
        .source
        .as_deref()
        .and_then(spec_number)
        .or_else(|| front_matter_number(&document.text))?;
    let catalog = market.catalog.read().await;
    let mut sections: Vec<(&LibraryEntry, &Arc<App>)> = catalog
        .library
        .iter()
        .filter(|(_, entry)| entry.number == number)
        .filter_map(|(id, entry)| {
            catalog
                .pools
                .get(id)
                .and_then(|epochs| epochs.last_key_value())
                .map(|(_, app)| (entry, app))
        })
        .filter(|(_, app)| app.config.pool.model == document.model)
        .collect();
    if sections.is_empty() {
        return None;
    }
    sections.sort_by_key(|(entry, _)| entry.position);
    let (first, _) = sections[0];
    let listed: Vec<Value> = sections
        .iter()
        .map(|(entry, app)| {
            json!({
                "pool_id": app.config.pool.id,
                "model": app.config.pool.model,
                "section": entry.section,
                "slug": entry.slug,
                "source": entry.source,
            })
        })
        .collect();
    Some(reply(
        StatusCode::CONFLICT,
        json!({
            "error": "this spec is in the operator's library: read one of its section pools",
            "status": "in_library",
            "library": {
                "id": format!("{}-{}", first.collection, first.number),
                "title": first.title,
                "number": first.number,
            },
            "sections": listed,
            "charged": false,
        }),
    ))
}

fn limits(publishing: &Publishing, published: usize) -> Value {
    json!({
        "published_pools": published,
        "max_published_pools": publishing.max,
        "seconds_between_publishes_per_wallet": publishing.interval,
        "max_document_bytes": MAX_DOCUMENT_BYTES,
        "models": publishing.models,
    })
}

fn reply(status: StatusCode, body: Value) -> Response {
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
}

async fn existing(market: &Market, id: &str) -> Result<Option<Response>, ApiError> {
    let Ok(app) = market.select(id, None).await else {
        return Ok(None);
    };
    let next = app.ledger.lock().await.readers()? + 1;
    let pool = &app.config.pool;
    Ok(Some(reply(
        StatusCode::OK,
        exists_body(
            id,
            &pool.content_hash,
            &pool.model,
            pool.epoch,
            next,
            pool.cost,
        )?,
    )))
}

/// A duplicate document pays no fee: the answer points at the existing pool and its price.
fn exists_body(
    id: &str,
    content_hash: &str,
    model: &str,
    epoch: u64,
    next: u64,
    cost: u128,
) -> Result<Value, ApiError> {
    let price = pricing::payment(cost, next)?;
    Ok(json!({
        "status": "exists",
        "pool_id": id,
        "content_hash": content_hash,
        "model": model,
        "epoch": epoch,
        "next_reader": next,
        "prefix_price": price.to_string(),
        "next": format!(
            "This pool already exists, so there is no publish fee. Buy a read at POST \
             /v1/chat/completions with X-SplitFill-Pool: {id}. You would be reader {next}."
        ),
    }))
}

fn rejected(status: StatusCode, message: &str, detail: Option<&str>) -> Response {
    reply(status, json!({"error": message, "detail": detail}))
}

pub(super) async fn create(
    State(market): State<Arc<Market>>,
    headers: HeaderMap,
    Json(request): Json<PublishRequest>,
) -> Result<Response, ApiError> {
    let publishing = market.publishing.as_ref().ok_or(ApiError(
        StatusCode::FORBIDDEN,
        "publishing is turned off on this gateway",
    ))?;
    let config = &market.template;
    let document = Document::from_request(request, &publishing.models)?;
    if publishing.blocked(&document.content_hash)? {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "this document is blocked on this gateway",
        ));
    }
    if !headers.contains_key("payment-signature")
        && let Some(response) = existing(&market, &document.id).await?
    {
        return Ok(response);
    }
    // Serialize publishes. Checks below stay true until this request finishes.
    let mut store = publishing.store.lock().await;
    if let Some(response) = replay(&store, config, publishing, &headers, &document.id)? {
        return Ok(response);
    }
    if let Some(response) = existing(&market, &document.id).await? {
        return Ok(response);
    }
    let now = unix_time()?;
    let attestation = Attestation::parse(&headers, &document.content_hash, now)?;
    let published = market.catalog.read().await.publishers.len();
    let in_flight: usize = store.query_row(
        "SELECT COUNT(*) FROM publications WHERE status = 'pending'",
        [],
        |row| row.get(0),
    )?;

    if !headers.contains_key("payment-signature") {
        if let Some(response) = library_redirect(&market, &document).await {
            return Ok(response);
        }
        check_capacity(published, in_flight, publishing.max)?;
        if let Some(response) = fits(publishing, &document, None, 0).await? {
            return Ok(response);
        }
        let deadline = now.saturating_add(QUOTE_TIMEOUT_SECONDS);
        let terms = fee_terms(config, publishing, &document, deadline)?;
        let payment = json!({
            "x402Version": 2,
            "error": "PAYMENT-SIGNATURE required with current terms",
            "resource": {
                "url": publishing.pools_url(),
                "description": "SplitFill publish fee",
                "mimeType": "application/json",
            },
            "accepts": [terms],
        });
        let mut response = reply(
            StatusCode::PAYMENT_REQUIRED,
            json!({
                "status": "payment_required",
                "pool_id": document.id,
                "content_hash": document.content_hash,
                "model": document.model,
                "publish_fee": publishing.fee.to_string(),
                "first_read_price": config.pool.cost.to_string(),
                "quote_expires_at": deadline,
                "attestation": attestation_template(config, &document.content_hash),
                "limits": limits(publishing, published),
                "notice": NOTICE,
                "next": "Sign the attestation, sign the fee authorization, and send both with \
                         the same body. Then buy your own read as reader 1 at the full prefill \
                         price.",
            }),
        );
        response
            .headers_mut()
            .insert("payment-required", encode(&payment)?);
        return Ok(response);
    }

    let payment = Authorization::parse(&headers)?;
    let attestation = check_publisher(attestation, &payment.payer)?;
    let retained: Option<(String, String, String)> = store
        .query_row(
            "SELECT proof, status, pool_id FROM publications WHERE key = ?1",
            params![payment.key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    match retained {
        Some((proof, _, pool)) if proof != payment.proof || pool != document.id => {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "payment already bound to another publish request",
            ));
        }
        Some((_, status, _)) if status == "failed" => {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "this fee authorization was rejected; request a new quote",
            ));
        }
        // A retry after a lost response resumes the retained publish.
        Some(_) => {
            if pending_job(&store, &payment.key)?.is_some_and(|job| job.read.is_some()) {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "this payment publishes and reads; resend it to POST /v1/chat/completions",
                ));
            }
        }
        None => {
            let offered =
                payment.payload["accepted"]["extra"]["splitfill"]["quoteExpiresAt"].as_u64();
            let deadline = offered
                .filter(|&expiry| now < expiry && expiry <= now + QUOTE_TIMEOUT_SECONDS)
                .ok_or(ApiError(
                    StatusCode::PAYMENT_REQUIRED,
                    "the publish quote expired; request a new one",
                ))?;
            if let Some(response) = library_redirect(&market, &document).await {
                return Ok(response);
            }
            let terms = fee_terms(config, publishing, &document, deadline)?;
            check_fee(&payment, &terms, publishing.fee, &config.pay_to)?;
            check_rate(&store, &payment.payer, now, publishing.interval)?;
            check_capacity(published, in_flight, publishing.max)?;
            if let Some(response) = fits(publishing, &document, None, 0).await? {
                return Ok(response);
            }
            let job = Job {
                key: payment.key.clone(),
                payer: payment.payer.clone(),
                bridge: json!({
                    "x402Version": 2,
                    "paymentPayload": payment.payload,
                    "paymentRequirements": payment.payload["accepted"],
                    "attestation": attestation.wire(),
                    "uri": format!("{}/{}/document", publishing.pools_url(), document.id),
                }),
                model: document.model.clone(),
                document: document.text.clone(),
                source: document.source.clone(),
                name: verified_name(&headers, publishing, config, &payment.payer).await,
                created_at: now,
                result: None,
                read: None,
                request_hash: None,
            };
            store.execute(
                "INSERT INTO publications(key, proof, payer, pool_id, created_at, status, job)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6)",
                params![
                    payment.key,
                    payment.proof,
                    payment.payer,
                    document.id,
                    now as i64,
                    serde_json::to_string(&job).map_err(catalog_error)?
                ],
            )?;
        }
    }

    let job = pending_job(&store, &payment.key)?.ok_or(ApiError(
        StatusCode::CONFLICT,
        "this fee authorization already published a pool",
    ))?;
    match attempt(&market, publishing, &mut store, &job).await? {
        Outcome::Rejected(response) => Ok(response),
        Outcome::Pending => {
            drop(store);
            resume_later(market.clone(), job.key);
            Ok(reply(
                StatusCode::ACCEPTED,
                json!({
                    "status": "confirming",
                    "pool_id": document.id,
                    "next": format!(
                        "The fee or the registration is still confirming. The gateway finishes \
                         this publish on its own. Check GET /v1/pools/{} in a few seconds, or \
                         send the same signed request again. Do not sign a new fee.",
                        document.id
                    ),
                }),
            ))
        }
        Outcome::Published { details, outcome } => {
            drop(store);
            published_response(
                config,
                publishing,
                &payment.payer,
                &document.id,
                &details,
                &outcome,
            )
        }
    }
}

/// 201 for a publish this fee paid for. A resent request gets the same answer.
fn published_response(
    config: &Config,
    publishing: &Publishing,
    payer: &str,
    id: &str,
    details: &Value,
    outcome: &Value,
) -> Result<Response, ApiError> {
    let fee_transaction = outcome["transaction"].clone();
    let settlement = json!({
        "success": true,
        "network": config.network,
        "transaction": fee_transaction,
        "payer": payer,
        "amount": publishing.fee.to_string(),
    });
    let mut response = reply(
        StatusCode::CREATED,
        json!({
            "status": "published",
            "pool": details,
            "transactions": {
                "fee": fee_transaction,
                "register": outcome["registerTransaction"],
                "epoch": outcome["epochTransaction"],
            },
            "notice": NOTICE,
            "next": format!(
                "Buy your own read now at POST /v1/chat/completions with X-SplitFill-Pool: {id}. \
                 You are reader 1 and pay the full prefill price. Later readers pay less, and \
                 part of what they pay comes back to you as a rebate."
            ),
        }),
    );
    response
        .headers_mut()
        .insert("payment-response", encode(&settlement)?);
    Ok(response)
}

/// The answer already given to this exact signed fee, if it published this pool.
fn replay(
    store: &Connection,
    config: &Config,
    publishing: &Publishing,
    headers: &HeaderMap,
    id: &str,
) -> Result<Option<Response>, ApiError> {
    let Ok(payment) = Authorization::parse(headers) else {
        return Ok(None);
    };
    let row: Option<(String, String, String, String)> = store
        .query_row(
            "SELECT proof, status, pool_id, job FROM publications WHERE key = ?1",
            params![payment.key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    let Some((proof, status, pool, job)) = row else {
        return Ok(None);
    };
    if proof != payment.proof || status != "published" || pool != id {
        return Ok(None);
    }
    let job: Job = serde_json::from_str(&job).map_err(catalog_error)?;
    let Some(result) = job.result.filter(|_| job.read.is_none()) else {
        return Ok(None);
    };
    published_response(
        config,
        publishing,
        &job.payer,
        id,
        &result["details"],
        &result["outcome"],
    )
    .map(Some)
}

/// Everything needed to finish a paid publish without the client, kept until it ends.
#[derive(Deserialize, serde::Serialize)]
struct Job {
    key: String,
    payer: String,
    bridge: Value,
    model: String,
    document: String,
    source: Option<String>,
    name: Option<String>,
    created_at: u64,
    /// The pool and transactions, once published, so a resent request gets the same 201.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    /// For one payment that publishes and reads: the question, as `{model, messages, max_tokens}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    read: Option<Value>,
    /// Binds the paid question to the payment, as the read ledger does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_hash: Option<String>,
}

/// Reader 1 of a pool published and read in one payment, as the bridge reported it.
pub(super) struct Founder {
    authorization: Authorization,
    request_hash: String,
    paid: String,
    outcome: Value,
}

impl Founder {
    /// Check the vault receipt for reader 1 at price C, then put the read in the new
    /// pool's ledger. Called before the pool is listed. Safe to call again.
    pub(super) async fn record(&self, app: &App) -> Result<(), ApiError> {
        let cost = app.config.pool.cost;
        let mut settlement =
            confirmed_record(app, &self.authorization, 1, &self.paid, cost, &self.outcome).await?;
        settlement["readCost"] = json!(cost.to_string());
        settlement["publishFee"] = self.outcome["publishFee"].clone();
        let ledger = app.ledger.lock().await;
        if ledger.record_founder(&self.authorization, &self.request_hash, cost, &settlement)? {
            return Ok(());
        }
        match ledger.receipt(&self.authorization.key)? {
            Some(receipt) if receipt.index == 1 => Ok(()),
            _ => Err(ApiError(
                StatusCode::CONFLICT,
                "another reader is already recorded first in this pool",
            )),
        }
    }
}

enum Outcome {
    Published { details: Value, outcome: Value },
    Pending,
    Rejected(Response),
}

fn pending_job(store: &Connection, key: &str) -> Result<Option<Job>, ApiError> {
    let job: Option<String> = store
        .query_row(
            "SELECT job FROM publications WHERE key = ?1 AND status = 'pending'",
            params![key],
            |row| row.get(0),
        )
        .optional()?;
    job.map(|job| serde_json::from_str(&job).map_err(catalog_error))
        .transpose()
}

/// One call to the bridge. Safe to repeat: the bridge resumes from its journal.
async fn attempt(
    market: &Market,
    publishing: &Publishing,
    store: &mut Connection,
    job: &Job,
) -> Result<Outcome, ApiError> {
    let config = &market.template;
    let Ok(response) = publishing
        .client
        .post(format!("{}publish", config.facilitator))
        .json(&job.bridge)
        .send()
        .await
    else {
        return Ok(Outcome::Pending);
    };
    let status = response.status();
    let Ok(outcome) = response.json::<Value>().await else {
        return Ok(Outcome::Pending);
    };
    if status == reqwest::StatusCode::BAD_REQUEST {
        fail(store, &job.key)?;
        return Ok(Outcome::Rejected(rejected(
            StatusCode::BAD_REQUEST,
            "the publish request was rejected before any fee or gas was spent",
            outcome["error"].as_str(),
        )));
    }
    if !status.is_success() {
        return Ok(Outcome::Pending);
    }
    match outcome["settlementStatus"].as_str() {
        Some("exists") => {
            fail(store, &job.key)?;
            return Ok(Outcome::Rejected(rejected(
                StatusCode::CONFLICT,
                "this document was registered on chain meanwhile; nothing was charged. \
                 Ask again for the normal read quote",
                None,
            )));
        }
        Some("rejected") => {
            fail(store, &job.key)?;
            return Ok(Outcome::Rejected(rejected(
                StatusCode::PAYMENT_REQUIRED,
                "the facilitator rejected the fee payment",
                None,
            )));
        }
        Some("expired_unpaid") => {
            fail(store, &job.key)?;
            return Ok(Outcome::Rejected(rejected(
                StatusCode::CONFLICT,
                "the fee authorization expired without a transfer; request a new quote",
                None,
            )));
        }
        _ => {}
    }
    let fee_transaction = outcome["transaction"]
        .as_str()
        .filter(|hash| valid_hex(hash, 32));
    let epoch = outcome["epoch"].as_u64().filter(|&epoch| epoch > 0);
    let (Some(fee_transaction), Some(epoch)) = (fee_transaction, epoch) else {
        return Ok(Outcome::Pending);
    };
    let paid = publishing.fee + job.read.as_ref().map_or(0, |_| config.pool.cost);
    if outcome["success"] != true
        || outcome["network"] != config.network
        || outcome["amount"] != paid.to_string()
        || !outcome["payer"]
            .as_str()
            .is_some_and(|payer| payer.eq_ignore_ascii_case(&job.payer))
    {
        return Ok(Outcome::Pending);
    }
    let founder = match (&job.read, &job.request_hash) {
        (Some(_), Some(request_hash)) => {
            if !outcome["vaultTransaction"]
                .as_str()
                .is_some_and(|hash| valid_hex(hash, 32))
            {
                return Ok(Outcome::Pending);
            }
            Some(Founder {
                authorization: Authorization::from_payload(job.bridge["paymentPayload"].clone())?,
                request_hash: request_hash.clone(),
                paid: paid.to_string(),
                outcome: outcome.clone(),
            })
        }
        _ => None,
    };
    let listed = add_listing(
        market,
        Listing {
            model: job.model.clone(),
            document: job.document.clone(),
            epoch,
            publisher: Some(Publisher {
                address: job.payer.clone(),
                name: job.name.clone(),
                source: job.source.clone(),
                published_at: job.created_at,
                fee_transaction: fee_transaction.to_owned(),
            }),
            library: None,
        },
        founder.as_ref(),
    )
    .await;
    let details = match listed {
        Ok(details) => details,
        // The vault record or the registry is not confirmed yet. The job stays pending.
        Err(error) if error.0 == StatusCode::SERVICE_UNAVAILABLE => return Ok(Outcome::Pending),
        Err(error) => return Err(error),
    };
    let mut finished = serde_json::to_value(job).map_err(catalog_error)?;
    finished["result"] = json!({"details": details, "outcome": outcome});
    store.execute(
        "UPDATE publications SET status = 'published', job = ?2 WHERE key = ?1",
        params![job.key, finished.to_string()],
    )?;
    Ok(Outcome::Published { details, outcome })
}

fn fail(store: &mut Connection, key: &str) -> Result<(), ApiError> {
    store.execute(
        "UPDATE publications SET status = 'failed' WHERE key = ?1",
        params![key],
    )?;
    Ok(())
}

/// Finish a paid publish in the background, so a client that drops never strands its fee.
pub(super) fn resume_later(market: Arc<Market>, key: String) {
    let Some(publishing) = market.publishing.as_ref() else {
        return;
    };
    let started = publishing
        .resuming
        .lock()
        .is_ok_and(|mut active| active.insert(key.clone()));
    if !started {
        return;
    }
    tokio::spawn(async move {
        for _ in 0..RESUME_ATTEMPTS {
            tokio::time::sleep(RESUME_INTERVAL).await;
            let Some(publishing) = market.publishing.as_ref() else {
                break;
            };
            let mut store = publishing.store.lock().await;
            let job = match pending_job(&store, &key) {
                Ok(Some(job)) => job,
                _ => break,
            };
            match attempt(&market, publishing, &mut store, &job).await {
                Ok(Outcome::Pending) => {}
                Ok(Outcome::Published { details, outcome }) => {
                    drop(store);
                    if job.read.is_some() {
                        // Have the founder's answer ready for when it sends the request again.
                        let result = json!({"details": details, "outcome": outcome});
                        if let Err(error) = finish_read(&market, &job, &result).await {
                            tracing::warn!(error = error.1, "founder answer not ready");
                        }
                    }
                    break;
                }
                Ok(Outcome::Rejected(_)) => break,
                Err(error) => tracing::warn!(error = error.1, "publish still pending"),
            }
        }
        if let Some(publishing) = market.publishing.as_ref()
            && let Ok(mut active) = publishing.resuming.lock()
        {
            active.remove(&key);
        }
    });
}

/// After a restart, pick up every publish that was paid for but not finished.
pub(super) async fn resume_pending(market: &Arc<Market>) -> Result<(), BoxError> {
    let Some(publishing) = market.publishing.as_ref() else {
        return Ok(());
    };
    let keys: Vec<String> = {
        let store = publishing.store.lock().await;
        let mut query = store.prepare("SELECT key FROM publications WHERE status = 'pending'")?;
        query
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?
    };
    for key in keys {
        resume_later(market.clone(), key);
    }
    Ok(())
}

async fn verified_name(
    headers: &HeaderMap,
    publishing: &Publishing,
    config: &Config,
    payer: &str,
) -> Option<String> {
    let claimed = headers
        .get("x-splitfill-name")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.len() <= 253)?;
    let account_chain_id = config
        .network
        .strip_prefix("eip155:")
        .and_then(|chain| chain.parse().ok())
        .unwrap_or_default();
    publishing
        .identity
        .verify(&identity::NameClaim {
            name: claimed.to_owned(),
            account: payer.to_owned(),
            account_chain_id,
        })
        .await
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "ENS identity check unavailable");
            None
        })
}

/// `splitfill.publish` in a chat request: the document to publish, and the attestation.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PublishSpec {
    document: String,
    model: String,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    attestation: Option<Attestation>,
}

/// `POST /v1/chat/completions` with `splitfill.publish`: publish a document and read it
/// as reader 1 in one payment of C + fee. An existing pool answers with its normal quote
/// and never charges the fee.
pub(super) async fn publish_read(
    market: Arc<Market>,
    headers: HeaderMap,
    body: Value,
) -> Result<Response, ApiError> {
    let publishing = market.publishing.as_ref().ok_or(ApiError(
        StatusCode::FORBIDDEN,
        "publishing is turned off on this gateway",
    ))?;
    if headers.contains_key("x-splitfill-pool") || !body["splitfill"]["pool_id"].is_null() {
        return Err(bad_request(
            "send either splitfill.publish or a pool ID, not both",
        ));
    }
    let spec: PublishSpec =
        serde_json::from_value(body["splitfill"]["publish"].clone()).map_err(|_| {
            bad_request("splitfill.publish must be {document, model, source?, attestation?}")
        })?;
    let config = &market.template;
    let document = Document::from_request(
        PublishRequest {
            document: spec.document,
            model: spec.model,
            source: spec.source,
        },
        &publishing.models,
    )?;
    if body["model"] != document.model.as_str() {
        return Err(bad_request(
            "the request model must match splitfill.publish.model",
        ));
    }
    let (question, max_tokens) = read_question(&body)?;
    let read = json!({
        "model": document.model,
        "messages": [{"role": "user", "content": question}],
        "max_tokens": max_tokens,
    });
    let request_hash = digest(read.to_string().as_bytes());
    if publishing.blocked(&document.content_hash)? {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "this document is blocked on this gateway",
        ));
    }
    let payment = if headers.contains_key("payment-signature") {
        Some(Authorization::parse(&headers)?)
    } else {
        None
    };
    // A payment for the normal quote of an existing pool is a plain read.
    let Some(payment) = payment.filter(|payment| {
        payment.payload["accepted"]["extra"]["splitfill"]["kind"] == "publish_read"
    }) else {
        if market.select(&document.id, None).await.is_ok() {
            return read_existing(&market, &document.id, headers, &read).await;
        }
        if let Some(response) = library_redirect(&market, &document).await {
            return Ok(response);
        }
        let store = publishing.store.lock().await;
        let published = market.catalog.read().await.publishers.len();
        let in_flight = in_flight(&store)?;
        check_capacity(published, in_flight, publishing.max)?;
        if let Some(response) = fits(publishing, &document, Some(question), max_tokens).await? {
            return Ok(response);
        }
        return read_quote(config, publishing, &document, published);
    };

    // Serialize publishes. Checks below stay true until this request finishes.
    let mut store = publishing.store.lock().await;
    let retained: Option<(String, String, String, String)> = store
        .query_row(
            "SELECT proof, status, pool_id, job FROM publications WHERE key = ?1",
            params![payment.key],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    match retained {
        Some((proof, _, pool, _)) if proof != payment.proof || pool != document.id => {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "payment already bound to another publish request",
            ));
        }
        Some((_, status, _, job)) => {
            let job: Job = serde_json::from_str(&job).map_err(catalog_error)?;
            if job.request_hash.as_deref() != Some(request_hash.as_str()) {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "payment already bound to another question",
                ));
            }
            if status == "failed" {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "this authorization was rejected; request a new quote",
                ));
            }
            if status == "published" {
                drop(store);
                let result = job.result.clone().ok_or_else(pending)?;
                return finish_read(&market, &job, &result).await;
            }
            // Still pending: a retry after a lost response resumes the same publish.
        }
        None => {
            if market.select(&document.id, None).await.is_ok() {
                // Someone published this text after the quote. Nothing was charged:
                // answer with the normal quote for the existing pool.
                drop(store);
                let mut headers = headers;
                headers.remove("payment-signature");
                return read_existing(&market, &document.id, headers, &read).await;
            }
            if let Some(response) = library_redirect(&market, &document).await {
                return Ok(response);
            }
            let now = unix_time()?;
            let attestation = match spec.attestation {
                Some(attestation) => Some(attestation.check(&document.content_hash, now)?),
                None => Attestation::parse(&headers, &document.content_hash, now)?,
            };
            let attestation = check_publisher(attestation, &payment.payer)?;
            let offered =
                payment.payload["accepted"]["extra"]["splitfill"]["quoteExpiresAt"].as_u64();
            let deadline = offered
                .filter(|&expiry| now < expiry && expiry <= now + QUOTE_TIMEOUT_SECONDS)
                .ok_or(ApiError(
                    StatusCode::PAYMENT_REQUIRED,
                    "the publish quote expired; request a new one",
                ))?;
            let terms = publish_terms(config, publishing, &document, deadline, true)?;
            check_fee(
                &payment,
                &terms,
                config.pool.cost + publishing.fee,
                &config.pay_to,
            )?;
            check_rate(&store, &payment.payer, now, publishing.interval)?;
            let published = market.catalog.read().await.publishers.len();
            check_capacity(published, in_flight(&store)?, publishing.max)?;
            if let Some(response) = fits(publishing, &document, Some(question), max_tokens).await? {
                return Ok(response);
            }
            let job = Job {
                key: payment.key.clone(),
                payer: payment.payer.clone(),
                bridge: json!({
                    "x402Version": 2,
                    "paymentPayload": payment.payload,
                    "paymentRequirements": payment.payload["accepted"],
                    "attestation": attestation.wire(),
                    "uri": format!("{}/{}/document", publishing.pools_url(), document.id),
                }),
                model: document.model.clone(),
                document: document.text.clone(),
                source: document.source.clone(),
                name: verified_name(&headers, publishing, config, &payment.payer).await,
                created_at: now,
                result: None,
                read: Some(read.clone()),
                request_hash: Some(request_hash.clone()),
            };
            store.execute(
                "INSERT INTO publications(key, proof, payer, pool_id, created_at, status, job)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6)",
                params![
                    payment.key,
                    payment.proof,
                    payment.payer,
                    document.id,
                    now as i64,
                    serde_json::to_string(&job).map_err(catalog_error)?
                ],
            )?;
        }
    }

    let job = pending_job(&store, &payment.key)?.ok_or_else(pending)?;
    match attempt(&market, publishing, &mut store, &job).await? {
        Outcome::Rejected(response) => Ok(response),
        Outcome::Pending => {
            drop(store);
            resume_later(market.clone(), job.key);
            Ok(reply(
                StatusCode::ACCEPTED,
                json!({
                    "status": "confirming",
                    "pool_id": document.id,
                    "next": "The payment, the registration or the vault record is still \
                             confirming. The gateway finishes this on its own. Send the same \
                             signed request again in a few seconds for your answer. Do not \
                             sign a new payment.",
                }),
            ))
        }
        Outcome::Published { details, outcome } => {
            drop(store);
            let result = json!({"details": details, "outcome": outcome});
            finish_read(&market, &job, &result).await
        }
    }
}

fn in_flight(store: &Connection) -> Result<usize, ApiError> {
    Ok(store.query_row(
        "SELECT COUNT(*) FROM publications WHERE status = 'pending'",
        [],
        |row| row.get(0),
    )?)
}

/// The normal read for a pool that already exists: a quote for reader n, or a paid read.
async fn read_existing(
    market: &Arc<Market>,
    id: &str,
    headers: HeaderMap,
    read: &Value,
) -> Result<Response, ApiError> {
    let mut body = read.clone();
    body["splitfill"] = json!({"pool_id": id});
    super::read(State(market.clone()), headers, Json(body)).await
}

/// 402 for one payment of C + fee that publishes the document and reads it as reader 1.
fn read_quote(
    config: &Config,
    publishing: &Publishing,
    document: &Document,
    published: usize,
) -> Result<Response, ApiError> {
    let deadline = unix_time()?.saturating_add(QUOTE_TIMEOUT_SECONDS);
    let terms = publish_terms(config, publishing, document, deadline, true)?;
    let total = config.pool.cost + publishing.fee;
    let payment = json!({
        "x402Version": 2,
        "error": "PAYMENT-SIGNATURE required with current terms",
        "resource": {
            "url": config.resource.as_str(),
            "description": "SplitFill publish fee and first read",
            "mimeType": "application/json",
        },
        "accepts": [terms],
    });
    let mut attestation = attestation_template(config, &document.content_hash);
    attestation["body_field"] = json!("splitfill.publish.attestation");
    let mut response = reply(
        StatusCode::PAYMENT_REQUIRED,
        json!({
            "status": "payment_required",
            "kind": "publish_read",
            "pool_id": document.id,
            "content_hash": document.content_hash,
            "model": document.model,
            "epoch": 1,
            "n_next": 1,
            "standalone_prefix_price": config.pool.cost.to_string(),
            "prefix_price": config.pool.cost.to_string(),
            "publish_fee": publishing.fee.to_string(),
            "max_amount": total.to_string(),
            "authorization_ttl_seconds": QUOTE_TIMEOUT_SECONDS,
            "quote_expires_at": deadline,
            "attestation": attestation,
            "limits": limits(publishing, published),
            "notice": NOTICE,
            "next": "Sign the attestation and one authorization for max_amount: your read as \
                     reader 1 at the full prefill price plus the publish fee. Send the same body \
                     again with the attestation in splitfill.publish.attestation and the \
                     authorization in PAYMENT-SIGNATURE.",
        }),
    );
    response
        .headers_mut()
        .insert("payment-required", encode(&payment)?);
    Ok(response)
}

/// The founder's answer, with the receipt for the one payment. Runs the inference once;
/// a resent request gets the stored answer.
async fn finish_read(market: &Market, job: &Job, result: &Value) -> Result<Response, ApiError> {
    let read = job.read.as_ref().ok_or_else(pending)?;
    let outcome = &result["outcome"];
    let id = result["details"]["pool_id"]
        .as_str()
        .ok_or_else(pending)?
        .to_owned();
    let app = market.select(&id, outcome["epoch"].as_u64()).await?;
    let receipt = {
        let ledger = app.ledger.lock().await;
        let receipt = ledger.receipt(&job.key)?.ok_or_else(pending)?;
        if !receipt.output.is_null() {
            receipt
        } else {
            match founder_answer(&app, read, &job.key).await {
                Ok(output) => {
                    ledger.fill_output(&job.key, &output)?;
                    ledger.receipt(&job.key)?.ok_or_else(pending)?
                }
                Err(error) => {
                    tracing::warn!(error = error.1, "founder inference failed");
                    return Ok(rejected(
                        StatusCode::BAD_GATEWAY,
                        "your read is paid and recorded as reader 1, but the answer failed; \
                         send the same signed request again for it, you will not be charged again",
                        Some(&id),
                    ));
                }
            }
        }
    };
    let mut output = receipt.output;
    output["splitfill"]["published"] = json!({
        "pool": result["details"],
        "publish_fee": outcome["publishFee"],
        "transactions": {
            "payment": outcome["transaction"],
            "register": outcome["registerTransaction"],
            "epoch": outcome["epochTransaction"],
            "vault": outcome["vaultTransaction"],
        },
        "notice": NOTICE,
    });
    let mut response = reply(StatusCode::OK, output);
    response
        .headers_mut()
        .insert("payment-response", encode(&receipt.settlement)?);
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(value: &Value) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-splitfill-attestation",
            HeaderValue::from_str(&STANDARD.encode(value.to_string())).unwrap(),
        );
        headers
    }

    fn attestation(expires_at: u64) -> Value {
        json!({
            "publisher": format!("0x{}", "ab".repeat(20)),
            "contentHash": format!("0x{}", "cd".repeat(32)),
            "expiresAt": expires_at,
            "signature": format!("0x{}", "11".repeat(65)),
        })
    }

    #[test]
    fn attestation_must_name_the_document_and_expire_within_a_year() {
        let hash = format!("0x{}", "cd".repeat(32));
        let now = 1_000_000;
        assert!(
            Attestation::parse(&HeaderMap::new(), &hash, now)
                .unwrap()
                .is_none()
        );
        let ok = Attestation::parse(&headers(&attestation(now + 60)), &hash, now).unwrap();
        assert_eq!(ok.unwrap().expires_at, now + 60);
        let other = format!("0x{}", "ee".repeat(32));
        assert!(Attestation::parse(&headers(&attestation(now + 60)), &other, now).is_err());
        assert!(Attestation::parse(&headers(&attestation(now)), &hash, now).is_err());
        let too_far = now + MAX_ATTESTATION_SECONDS + 1;
        assert!(Attestation::parse(&headers(&attestation(too_far)), &hash, now).is_err());
        let mut short = attestation(now + 60);
        short["signature"] = json!("0x1234");
        assert!(Attestation::parse(&headers(&short), &hash, now).is_err());
    }

    fn request(document: &str, model: &str) -> PublishRequest {
        PublishRequest {
            document: document.into(),
            model: model.into(),
            source: None,
        }
    }

    #[test]
    fn a_document_that_leaves_no_room_for_the_read_is_refused() {
        assert!(check_fit(12_000, 128, Some(12_288)).is_none());
        assert!(check_fit(12_160, 128, Some(12_288)).is_none());
        let refused = check_fit(12_161, 128, Some(12_288)).expect("over the limit");
        assert_eq!(refused.status(), StatusCode::PAYLOAD_TOO_LARGE);
        // Without a reported or configured context length there is nothing to check.
        assert!(check_fit(u64::MAX, 128, None).is_none());
    }

    #[test]
    fn a_source_or_front_matter_names_the_spec() {
        for (source, number) in [
            ("https://eips.ethereum.org/EIPS/eip-7702", Some(7702)),
            (
                "https://eips.ethereum.org/EIPS/eip-7702#specification",
                Some(7702),
            ),
            ("https://ercs.ethereum.org/ERCS/erc-20", Some(20)),
            (
                "https://github.com/ethereum/EIPs/blob/master/EIPS/eip-8141.md",
                Some(8141),
            ),
            (
                "https://raw.githubusercontent.com/ethereum/ERCs/master/ERCS/erc-4337.md",
                Some(4337),
            ),
            ("EIP-7702", Some(7702)),
            ("erc 20", Some(20)),
            ("https://example.org/EIPS/eip-7702", None),
            (
                "https://github.com/someone/EIPs/blob/master/EIPS/eip-1.md",
                None,
            ),
            ("https://eips.ethereum.org/EIPS/eip-0", None),
            ("my notes on eip-7702", None),
        ] {
            assert_eq!(spec_number(source), number, "{source}");
        }
        assert_eq!(
            front_matter_number("---\neip: 7702\ntitle: x\n---\n\nBody"),
            Some(7702)
        );
        assert_eq!(front_matter_number("eip: 7702"), None);
    }

    #[tokio::test]
    async fn an_unreachable_tokenizer_refuses_before_any_quote() {
        let error = fits(&publishing(), &doc("hello"), None, 0)
            .await
            .unwrap_err();
        assert_eq!(error.0, StatusCode::BAD_GATEWAY);
    }

    #[tokio::test]
    async fn the_tokenizer_count_and_context_length_decide_the_fit() {
        use axum::{Router, routing::post};
        use tokio::net::TcpListener;

        // Like vLLM: one token per word of every message, and its own context length.
        let app = Router::new().route(
            "/tokenize",
            post(|Json(body): Json<Value>| async move {
                let words: usize = body["messages"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|message| {
                        message["content"]
                            .as_str()
                            .unwrap()
                            .split_whitespace()
                            .count()
                    })
                    .sum();
                Json(json!({"count": words, "max_model_len": 1000, "tokens": []}))
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut publishing = publishing();
        publishing.upstream_url = Url::parse(&format!("http://{addr}/")).unwrap();

        // 500 words + "Request reference: <hash>" + a 2-word question + 128 answer tokens fit.
        let short = doc(&"word ".repeat(500));
        assert!(
            fits(&publishing, &short, Some("Why now?"), 128)
                .await
                .unwrap()
                .is_none()
        );
        // POST /v1/pools reserves room for a question it has not seen.
        let long = doc(&"word ".repeat(700));
        assert!(
            fits(&publishing, &long, Some("Why now?"), 128)
                .await
                .unwrap()
                .is_none()
        );
        let refused = fits(&publishing, &long, None, 0)
            .await
            .unwrap()
            .expect("no room");
        assert_eq!(refused.status(), StatusCode::PAYLOAD_TOO_LARGE);
        // A configured length wins over the one the host reports.
        publishing.max_model_len = Some(2000);
        assert!(fits(&publishing, &long, None, 0).await.unwrap().is_none());
    }

    #[test]
    fn too_large_and_wrong_model_are_refused() {
        let models = vec!["splitfill-a".to_owned()];
        let at_limit = "x".repeat(MAX_DOCUMENT_BYTES);
        assert!(Document::from_request(request(&at_limit, "splitfill-a"), &models).is_ok());
        // Outer whitespace does not count, the text itself does.
        let padded = format!("  {at_limit}\n");
        assert!(Document::from_request(request(&padded, "splitfill-a"), &models).is_ok());
        let large = "x".repeat(MAX_DOCUMENT_BYTES + 1);
        let error = Document::from_request(request(&large, "splitfill-a"), &models).unwrap_err();
        assert_eq!(error.0, StatusCode::BAD_REQUEST);
        assert!(Document::from_request(request("   ", "splitfill-a"), &models).is_err());
        let error = Document::from_request(request("text", "other-model"), &models).unwrap_err();
        assert_eq!(error.1, "model is not on this gateway's publish allowlist");
    }

    #[test]
    fn pool_id_matches_the_operator_tool() {
        let models = vec!["mock".to_owned()];
        let document =
            Document::from_request(request("  public text \n", "mock"), &models).unwrap();
        let expected = hash_pool_id("mock", "public text").unwrap();
        assert_eq!(document.id, format!("0x{}", hex::encode(expected)));
        assert_eq!(document.text, "public text");
    }

    #[test]
    fn cap_is_reached_counting_publishes_in_flight() {
        assert!(check_capacity(0, 1, 2).is_ok());
        assert_eq!(check_capacity(1, 1, 2).unwrap_err().0, StatusCode::CONFLICT);
        assert!(check_capacity(2, 0, 2).is_err());
    }

    #[test]
    fn one_publish_per_wallet_per_interval() {
        let store = Connection::open_in_memory().unwrap();
        init_store(&store).unwrap();
        let payer = format!("0x{}", "ab".repeat(20));
        let now = 10_000;
        assert!(check_rate(&store, &payer, now, 3600).is_ok());
        let insert = |key: &str, at: u64, status: &str| {
            store
                .execute(
                    "INSERT INTO publications VALUES (?1, 'p', ?2, 'pool', ?3, ?4, '{}')",
                    params![key, payer, at as i64, status],
                )
                .unwrap();
        };
        insert("rejected", now - 10, "failed");
        assert!(check_rate(&store, &payer, now, 3600).is_ok());
        insert("old", now - 3601, "published");
        assert!(check_rate(&store, &payer, now, 3600).is_ok());
        insert("recent", now - 10, "pending");
        let error = check_rate(&store, &payer, now, 3600).unwrap_err();
        assert_eq!(error.0, StatusCode::TOO_MANY_REQUESTS);
        let other = format!("0x{}", "cd".repeat(20));
        assert!(check_rate(&store, &other, now, 3600).is_ok());
    }

    #[test]
    fn duplicate_document_pays_no_fee_and_reads_as_reader_n() {
        let body = exists_body("0xpool", "0xhash", "splitfill-a", 1, 2, 100_000).unwrap();
        assert_eq!(body["status"], "exists");
        assert_eq!(body["next_reader"], 2);
        assert_eq!(body["prefix_price"], "50000");
        assert!(body.get("publish_fee").is_none());
        let third = exists_body("0xpool", "0xhash", "splitfill-a", 1, 3, 100_000).unwrap();
        assert_eq!(third["prefix_price"], "33334");
    }

    fn fee_payment(terms: &Value, value: Option<&str>, prefix: &str) -> Authorization {
        let mut authorization = json!({
            "from": format!("0x{}", "ab".repeat(20)),
            "to": format!("0x{}", "22".repeat(20)),
            "validAfter": "0",
            "validBefore": "1060",
            "nonce": format!("{prefix}{}", "00".repeat(16)),
        });
        if let Some(value) = value {
            authorization["value"] = json!(value);
        }
        Authorization::from_payload(json!({
            "x402Version": 2,
            "accepted": terms,
            "payload": {"signature": format!("0x{}", "11".repeat(65)), "authorization": authorization},
        }))
        .unwrap()
    }

    #[test]
    fn fee_missing_or_too_small_is_refused() {
        let prefix = format!("0x{}", "ee".repeat(16));
        let pay_to = format!("0x{}", "22".repeat(20));
        let terms = json!({
            "amount": "10000",
            "payTo": pay_to,
            "extra": {"splitfill": {"kind": "publish", "noncePrefix": prefix, "quoteExpiresAt": 1060}},
        });
        assert!(
            check_fee(
                &fee_payment(&terms, Some("10000"), &prefix),
                &terms,
                10_000,
                &pay_to
            )
            .is_ok()
        );
        let small = check_fee(
            &fee_payment(&terms, Some("9999"), &prefix),
            &terms,
            10_000,
            &pay_to,
        );
        assert_eq!(small.unwrap_err().0, StatusCode::PAYMENT_REQUIRED);
        assert!(check_fee(&fee_payment(&terms, None, &prefix), &terms, 10_000, &pay_to).is_err());
        let other_prefix = format!("0x{}", "dd".repeat(16));
        assert!(
            check_fee(
                &fee_payment(&terms, Some("10000"), &other_prefix),
                &terms,
                10_000,
                &pay_to
            )
            .is_err()
        );
        let mut cheaper = terms.clone();
        cheaper["amount"] = json!("1");
        // Terms the client edited no longer match the quote.
        assert!(
            check_fee(
                &fee_payment(&cheaper, Some("10000"), &prefix),
                &terms,
                10_000,
                &pay_to
            )
            .is_err()
        );
    }

    #[test]
    fn attestation_from_another_wallet_or_none_is_refused() {
        let hash = format!("0x{}", "cd".repeat(32));
        let signed = || Attestation::parse(&headers(&attestation(2_000)), &hash, 1_000).unwrap();
        let payer = format!("0x{}", "AB".repeat(20));
        assert!(check_publisher(signed(), &payer).is_ok());
        let other = format!("0x{}", "99".repeat(20));
        assert_eq!(
            check_publisher(signed(), &other).unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
        assert!(check_publisher(None, &payer).is_err());
    }

    const COST: u128 = 100_000;
    const FEE: u128 = 10_000;

    fn config(database: PathBuf) -> Config {
        let url = Url::parse("http://127.0.0.1:9/").unwrap();
        Config {
            pool: crate::Pool::new("splitfill-a".into(), b"secret", COST).unwrap(),
            database,
            upstream: url.clone(),
            upstream_key: None,
            facilitator: url.clone(),
            rpc: url.clone(),
            vault: format!("0x{}", "33".repeat(20)),
            resource: url.join("v1/chat/completions").unwrap(),
            network: "eip155:84532".into(),
            facilitated: true,
            asset: format!("0x{}", "11".repeat(20)),
            pay_to: format!("0x{}", "22".repeat(20)),
            token_name: "USDC".into(),
            token_version: "2".into(),
            discovery_delay: 0,
            kv_events: None,
            kv_topic: String::new(),
            fee_initial: 0,
            fee_interval: 1,
            rent_initial: None,
            salt_secret: "secret".into(),
            registry: None,
            ens_verifier: None,
        }
    }

    fn publishing() -> Publishing {
        let store = Connection::open_in_memory().unwrap();
        init_store(&store).unwrap();
        Publishing {
            fee: FEE,
            max: 2,
            interval: 3600,
            models: vec!["splitfill-a".into()],
            blocklist: None,
            public: Url::parse("https://example.org/").unwrap(),
            client: http_client(None).unwrap(),
            upstream: http_client(None).unwrap(),
            upstream_url: Url::parse("http://127.0.0.1:9/").unwrap(),
            max_model_len: None,
            identity: Arc::new(identity::NoIdentity),
            store: Mutex::new(store),
            resuming: StdMutex::new(HashSet::new()),
        }
    }

    fn doc(text: &str) -> Document {
        Document::from_request(request(text, "splitfill-a"), &["splitfill-a".to_owned()]).unwrap()
    }

    #[test]
    fn one_payment_asks_for_cost_plus_fee_and_names_both_parts() {
        let config = config(PathBuf::new());
        let publishing = publishing();
        let document = doc("A public text.");
        let terms = publish_terms(&config, &publishing, &document, 1060, true).unwrap();
        let splitfill = &terms["extra"]["splitfill"];
        assert_eq!(terms["amount"], (COST + FEE).to_string());
        assert_eq!(splitfill["kind"], "publish_read");
        assert_eq!(splitfill["cost"], COST.to_string());
        assert_eq!(splitfill["fee"], FEE.to_string());
        assert_eq!(splitfill["index"], "1");
        assert_eq!(splitfill["vault"], config.vault);
        assert_eq!(splitfill["contentHash"], document.content_hash);
        assert_eq!(splitfill["poolId"], document.id);
        // The fee alone keeps its stage 1 terms, under a different nonce prefix.
        let fee_only = fee_terms(&config, &publishing, &document, 1060).unwrap();
        assert_eq!(fee_only["amount"], FEE.to_string());
        assert_eq!(fee_only["extra"]["splitfill"]["kind"], "publish");
        assert!(fee_only["extra"]["splitfill"].get("cost").is_none());
        assert_ne!(
            splitfill["noncePrefix"],
            fee_only["extra"]["splitfill"]["noncePrefix"]
        );
    }

    fn signed(terms: &Value, value: u128) -> Authorization {
        let prefix = terms["extra"]["splitfill"]["noncePrefix"].as_str().unwrap();
        fee_payment(terms, Some(&value.to_string()), prefix)
    }

    #[test]
    fn one_payment_must_be_exactly_cost_plus_fee() {
        let config = config(PathBuf::new());
        let publishing = publishing();
        let document = doc("A public text.");
        let terms = publish_terms(&config, &publishing, &document, 1060, true).unwrap();
        let check = |payment: &Authorization| {
            check_fee(payment, &terms, COST + FEE, &config.pay_to).map_err(|error| error.0)
        };
        assert!(check(&signed(&terms, COST + FEE)).is_ok());
        // The fee part too low or too high, or the read without the fee.
        for value in [COST + FEE - 1, COST + FEE + 1, COST, FEE] {
            assert_eq!(
                check(&signed(&terms, value)),
                Err(StatusCode::PAYMENT_REQUIRED)
            );
        }
        // Terms with a different C, or for another document, are not the quote.
        let mut cheaper = terms.clone();
        cheaper["extra"]["splitfill"]["cost"] = json!((COST - 1).to_string());
        cheaper["amount"] = json!((COST - 1 + FEE).to_string());
        assert!(check(&signed(&cheaper, COST - 1 + FEE)).is_err());
        let other = doc("Another public text.");
        let elsewhere = publish_terms(&config, &publishing, &other, 1060, true).unwrap();
        assert!(check(&signed(&elsewhere, COST + FEE)).is_err());
        // A stage 1 fee authorization is not a publish and read payment.
        let fee_only = fee_terms(&config, &publishing, &document, 1060).unwrap();
        assert!(check(&signed(&fee_only, FEE)).is_err());
    }

    #[test]
    fn one_payment_attestation_must_name_the_document() {
        let document = doc("A public text.");
        let mut value = attestation(2_000);
        value["contentHash"] = json!(document.content_hash);
        let parsed: Attestation = serde_json::from_value(value.clone()).unwrap();
        assert!(parsed.check(&document.content_hash, 1_000).is_ok());
        let parsed: Attestation = serde_json::from_value(value.clone()).unwrap();
        let other = document_hash("Another public text.");
        assert!(parsed.check(&other, 1_000).is_err());
        // Expired.
        let parsed: Attestation = serde_json::from_value(value).unwrap();
        assert!(parsed.check(&document.content_hash, 2_000).is_err());
    }

    fn document_hash(text: &str) -> String {
        format!("0x{}", digest(text.as_bytes()))
    }

    #[test]
    fn a_stage_one_read_still_pays_exactly_ceil_c_over_n() {
        let config = config(PathBuf::new());
        for (index, price) in [(1, COST), (2, 50_000), (3, 33_334)] {
            let amount = pricing::payment(COST, index).unwrap();
            assert_eq!(amount, price);
            let terms = crate::terms(&config, index, amount, None).unwrap();
            assert_eq!(terms["amount"], price.to_string());
            assert!(terms["extra"]["splitfill"].get("kind").is_none());
            assert!(terms["extra"]["splitfill"].get("fee").is_none());
        }
    }

    #[test]
    fn founder_is_reader_one_in_the_ledger_before_anyone_else() {
        let path = std::env::temp_dir().join(format!(
            "splitfill-founder-{}-{}.sqlite3",
            std::process::id(),
            unix_time().unwrap()
        ));
        let _ = fs::remove_file(&path);
        let config = config(path.clone());
        let ledger = crate::Ledger::open(&path, &config).unwrap();
        let prefix = format!("0x{}", "ee".repeat(16));
        let terms = json!({"extra": {"splitfill": {"noncePrefix": prefix}}});
        let founder = signed(&terms, COST + FEE);
        let settlement = json!({"success": true, "amount": (COST + FEE).to_string()});
        assert!(
            ledger
                .record_founder(&founder, "hash", COST, &settlement)
                .unwrap()
        );
        // The next reader is quoted as reader 2 at once, before the answer exists.
        assert_eq!(ledger.readers().unwrap(), 1);
        let receipt = ledger.receipt(&founder.key).unwrap().unwrap();
        assert_eq!((receipt.index, receipt.amount), (1, COST));
        assert!(receipt.output.is_null());
        // Recording again does nothing. The answer is stored once.
        assert!(
            !ledger
                .record_founder(&founder, "hash", COST, &settlement)
                .unwrap()
        );
        ledger
            .fill_output(&founder.key, &json!({"answer": 1}))
            .unwrap();
        ledger
            .fill_output(&founder.key, &json!({"answer": 2}))
            .unwrap();
        let receipt = ledger.receipt(&founder.key).unwrap().unwrap();
        assert_eq!(receipt.output["answer"], 1);
        assert_eq!(receipt.settlement["amount"], (COST + FEE).to_string());
        drop(ledger);
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn source_is_a_short_single_line_label() {
        assert_eq!(clean_source(None).unwrap(), None);
        assert_eq!(clean_source(Some("  ".into())).unwrap(), None);
        assert_eq!(
            clean_source(Some(" https://example.org/a ".into())).unwrap(),
            Some("https://example.org/a".into())
        );
        assert!(clean_source(Some("line\nbreak".into())).is_err());
        assert!(clean_source(Some("x".repeat(MAX_SOURCE_BYTES + 1))).is_err());
    }

    #[test]
    fn blocklist_ignores_comments_and_case() {
        let hash = format!("0x{}", "AB".repeat(32));
        let text = format!("# taken down\n\n  {}  \n", hash.to_lowercase());
        assert!(blocklist_contains(&text, &hash));
        assert!(!blocklist_contains("# only a comment\n", &hash));
    }

    #[test]
    fn label_says_unreviewed_and_prefers_a_verified_name() {
        let mut publisher = Publisher {
            address: format!("0x{}", "ab".repeat(20)),
            name: None,
            source: None,
            published_at: 1,
            fee_transaction: format!("0x{}", "00".repeat(32)),
        };
        let label = publisher.public();
        assert_eq!(label["reviewed"], false);
        assert_eq!(
            label["label"],
            format!("published by {}, unreviewed", publisher.address)
        );
        publisher.name = Some("reader-1.splitfill.eth".into());
        assert_eq!(
            publisher.public()["label"],
            "published by reader-1.splitfill.eth, unreviewed"
        );
    }
}
