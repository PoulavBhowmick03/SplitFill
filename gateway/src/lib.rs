mod citation;
mod fees;
pub mod identity;
mod ledger;
mod market;
mod operations;
pub mod pricing;
mod residency;

use std::{
    env,
    error::Error,
    path::PathBuf,
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use reqwest::{Client, Url};
use serde_json::{Value, json};
use sha2::Sha256;
use sha3::{Digest, Keccak256};
use tokio::sync::Mutex;

use ledger::{Ledger, Receipt};

const DOCUMENT: &str = include_str!("../../fixtures/docs/filing.txt");
const TEMPLATE: &str = "splitfill-text-v1";
const CHAT: &str = "/v1/chat/completions";
const MAX_QUESTION_BYTES: usize = 16_384;
const QUOTE_TIMEOUT_SECONDS: u64 = 60;
const BASE_SEPOLIA_USDC: &str = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

type BoxError = Box<dyn Error + Send + Sync>;

#[derive(Clone)]
struct Pool {
    id: String,
    model: String,
    salt: String,
    cost: u128,
    document: String,
    content_hash: String,
    epoch: u64,
    /// Where the text comes from, for citations: a library spec and section, or a
    /// publisher's unchecked source label. None for the operator's plain pools.
    source: Option<Value>,
}

impl Pool {
    fn new(model: String, salt_secret: &[u8], cost: u128) -> Result<Self, BoxError> {
        Self::from_document(model, DOCUMENT, salt_secret, cost, 1)
    }

    fn from_document(
        model: String,
        document: &str,
        secret: &[u8],
        cost: u128,
        epoch: u64,
    ) -> Result<Self, BoxError> {
        let document = document.trim();
        let hash = hash_pool_id(&model, document)?;
        let mut salt = Hmac::<Sha256>::new_from_slice(secret)?;
        salt.update(&hash);
        if epoch != 1 {
            salt.update(&epoch.to_be_bytes());
        }
        Ok(Self {
            id: format!("0x{}", hex::encode(hash)),
            model,
            salt: hex::encode(salt.finalize().into_bytes()),
            cost,
            document: document.to_owned(),
            content_hash: format!("0x{}", digest(document.as_bytes())),
            epoch,
            source: None,
        })
    }
}

fn hash_pool_id(model: &str, document: &str) -> Result<[u8; 32], BoxError> {
    let mut id = Keccak256::new();
    for component in [model, TEMPLATE] {
        id.update(u64::try_from(component.len())?.to_be_bytes());
        id.update(component.as_bytes());
    }
    id.update(Keccak256::digest(document.trim().as_bytes()));
    Ok(id.finalize().into())
}

#[derive(Clone)]
pub struct Config {
    pool: Pool,
    database: PathBuf,
    upstream: Url,
    /// Optional bearer key for a hosted inference endpoint. Sent only to `upstream`.
    upstream_key: Option<String>,
    facilitator: Url,
    rpc: Url,
    vault: String,
    resource: Url,
    network: String,
    facilitated: bool,
    asset: String,
    pay_to: String,
    token_name: String,
    token_version: String,
    discovery_delay: i64,
    kv_events: Option<String>,
    kv_topic: String,
    fee_initial: u128,
    fee_interval: u32,
    rent_initial: Option<u128>,
    salt_secret: String,
    registry: Option<String>,
    ens_verifier: Option<Url>,
}

impl Config {
    pub fn load() -> Result<Self, BoxError> {
        let secret = env::var("SPLITFILL_SALT_SECRET")?;
        if secret.len() < 32 {
            return Err("SPLITFILL_SALT_SECRET must contain at least 32 bytes".into());
        }
        let cost = env::var("SPLITFILL_PREFIX_COST")
            .unwrap_or_else(|_| "100000".into())
            .parse()?;
        if cost == 0 {
            return Err("SPLITFILL_PREFIX_COST must be positive".into());
        }
        let asset = env::var("SPLITFILL_USDC")?;
        let pay_to = env::var("SPLITFILL_PAY_TO")?;
        if !valid_hex(&asset, 20) || !valid_hex(&pay_to, 20) {
            return Err("SPLITFILL_USDC and SPLITFILL_PAY_TO must be EVM addresses".into());
        }
        let chain_id: u64 = env::var("SPLITFILL_CHAIN_ID")?.parse()?;
        if !matches!(chain_id, 31337 | 84532) {
            return Err("unsupported chain: use Anvil or Base Sepolia".into());
        }
        let facilitated = match env::var("SPLITFILL_SETTLEMENT_MODE").as_deref() {
            Ok("facilitated") => true,
            Ok("atomic") => false,
            Err(env::VarError::NotPresent) => chain_id == 84532,
            _ => return Err("SPLITFILL_SETTLEMENT_MODE must be atomic or facilitated".into()),
        };
        if chain_id == 84532 && (!facilitated || !asset.eq_ignore_ascii_case(BASE_SEPOLIA_USDC)) {
            return Err("Base Sepolia requires facilitated settlement with Circle USDC".into());
        }
        let rpc = if chain_id == 31337 {
            loopback_url("SPLITFILL_RPC_URL")?
        } else {
            let rpc = parse_url("SPLITFILL_RPC_URL")?;
            if rpc.scheme() != "https" {
                return Err("Base Sepolia RPC must use HTTPS".into());
            }
            rpc
        };
        let vault = env::var("SPLITFILL_VAULT")?;
        if !valid_hex(&vault, 20) {
            return Err("SPLITFILL_VAULT must be an EVM address".into());
        }
        let discovery_delay = env::var("SPLITFILL_DISCOVERY_DELAY_SECONDS")
            .unwrap_or_else(|_| "60".into())
            .parse()?;
        if discovery_delay < 0 {
            return Err("discovery delay must be nonnegative".into());
        }
        let fee_initial = env::var("SPLITFILL_FEE_INITIAL")
            .unwrap_or_else(|_| "1000".into())
            .parse()?;
        let fee_interval = env::var("SPLITFILL_FEE_INTERVAL_SECONDS")
            .unwrap_or_else(|_| "5".into())
            .parse()?;
        let rent_initial = match env::var("SPLITFILL_RENT_INITIAL_BALANCE") {
            Ok(value) => Some(value.parse::<u128>()?),
            Err(env::VarError::NotPresent) => None,
            Err(error) => return Err(error.into()),
        };
        if rent_initial == Some(0) {
            return Err("initial rent balance must be positive".into());
        }
        if fee_initial == 0 || fee_interval == 0 {
            return Err("fee initial value and sample interval must be positive".into());
        }
        let ens_verifier = match env::var("SPLITFILL_ENS_VERIFIER_URL") {
            Ok(value) if !value.trim().is_empty() => {
                Some(loopback_url("SPLITFILL_ENS_VERIFIER_URL")?)
            }
            Ok(_) | Err(env::VarError::NotPresent) => None,
            Err(error) => return Err(error.into()),
        };
        Ok(Self {
            pool: Pool::new(
                env::var("SPLITFILL_MODEL").unwrap_or_else(|_| "mock".into()),
                secret.as_bytes(),
                cost,
            )?,
            database: env::var("SPLITFILL_DATABASE")
                .unwrap_or_else(|_| "splitfill.sqlite3".into())
                .into(),
            upstream: parse_url("VLLM_URL")?,
            upstream_key: env::var("VLLM_API_KEY").ok().filter(|key| !key.is_empty()),
            facilitator: loopback_url("SPLITFILL_FACILITATOR_URL")?,
            rpc,
            vault,
            resource: parse_url("SPLITFILL_PUBLIC_URL")?.join(CHAT)?,
            network: format!("eip155:{chain_id}"),
            facilitated,
            asset,
            pay_to,
            token_name: env::var("SPLITFILL_TOKEN_NAME").unwrap_or_else(|_| "USDC".into()),
            token_version: env::var("SPLITFILL_TOKEN_VERSION").unwrap_or_else(|_| "2".into()),
            discovery_delay,
            kv_events: env::var("VLLM_KV_EVENTS")
                .ok()
                .filter(|value| !value.is_empty()),
            kv_topic: env::var("VLLM_KV_TOPIC").unwrap_or_else(|_| "kv".into()),
            fee_initial,
            fee_interval,
            rent_initial,
            salt_secret: secret,
            registry: None,
            ens_verifier,
        })
    }
}

fn parse_url(key: &str) -> Result<Url, BoxError> {
    let mut url = Url::parse(&env::var(key)?)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(format!("{key} must be an HTTP base URL").into());
    }
    let pathname = format!("{}/", url.path().trim_end_matches('/'));
    url.set_path(&pathname);
    Ok(url)
}

fn loopback_url(key: &str) -> Result<Url, BoxError> {
    let url = parse_url(key)?;
    let loopback = url.host_str().is_some_and(|host| {
        host.trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback())
    });
    if !loopback {
        return Err(format!("{key} must point to a loopback IP").into());
    }
    Ok(url)
}

struct App {
    config: Config,
    client: Client,
    /// Talks to the inference host only. Carries its bearer key, if any.
    upstream_client: Client,
    ledger: Mutex<Ledger>,
    residency: Option<Arc<residency::Observer>>,
    fees: Arc<StdMutex<fees::FeeHistory>>,
    accepting: Arc<AtomicBool>,
    identity: Arc<dyn identity::AgentIdentity>,
}

pub async fn router(config: Config) -> Result<Router, BoxError> {
    if let Some(path) = env::var_os("SPLITFILL_MARKET_CATALOG") {
        return market::router(config, path.into()).await;
    }
    let app = build_app(config).await?;
    Ok(Router::new()
        .route("/healthz", get(|| async { StatusCode::NO_CONTENT }))
        .route("/v1/pools", get(list_pools))
        .route("/v1/fees", get(fee_history))
        .route("/v1/pools/{id}", get(get_pool))
        .route("/v1/pools/{id}/document", get(get_document))
        .route("/v1/pools/{id}/rebate", get(get_rebate))
        .route(CHAT, post(chat))
        .route(operations::PATH, get(operations::status))
        .layer(DefaultBodyLimit::max(32 * 1024))
        .with_state(app))
}

/// The gateway's HTTP client. A bearer key becomes a sensitive default header, and
/// redirects are off so the key can never follow a redirect to another host.
fn http_client(bearer: Option<&str>) -> Result<Client, BoxError> {
    let mut builder = Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy();
    if let Some(key) = bearer {
        let mut value = reqwest::header::HeaderValue::from_str(&format!("Bearer {key}"))
            .map_err(|_| "VLLM_API_KEY is not a valid header value")?;
        value.set_sensitive(true);
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(reqwest::header::AUTHORIZATION, value);
        builder = builder.default_headers(headers);
    }
    Ok(builder.build()?)
}

async fn build_app(config: Config) -> Result<Arc<App>, BoxError> {
    let client = http_client(None)?;
    let upstream_client = match &config.upstream_key {
        Some(key) => http_client(Some(key))?,
        None => client.clone(),
    };
    if config.facilitated {
        let response: Value = client
            .post(config.rpc.clone())
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []}))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let chain = response["result"]
            .as_str()
            .and_then(|value| value.strip_prefix("0x"))
            .and_then(|value| u64::from_str_radix(value, 16).ok())
            .ok_or("RPC chain ID is missing")?;
        if config.network != format!("eip155:{chain}") {
            return Err("RPC chain ID differs from SPLITFILL_CHAIN_ID".into());
        }
    }
    let ledger = Ledger::open(&config.database, &config)?;
    let residency = if let Some(endpoint) = &config.kv_events {
        let tokens = tokenize_public_prefix(&upstream_client, &config).await?;
        Some(Arc::new(residency::Observer::connect(
            endpoint,
            config.kv_topic.clone(),
            config.pool.salt.clone(),
            tokens,
        )?))
    } else {
        None
    };
    if config.rent_initial.is_some() && residency.is_none() {
        return Err("configured rent requires VLLM_KV_EVENTS".into());
    }
    let fees = fees::FeeHistory::open(
        &config.database,
        config.fee_initial,
        config.rent_initial,
        &config.pool.id,
    )?;
    if fees.visible_rent_balance(0)?.is_some() && residency.is_none() {
        return Err("a persisted rent account requires VLLM_KV_EVENTS".into());
    }
    let fees = Arc::new(StdMutex::new(fees));
    let accepting = Arc::new(AtomicBool::new(true));
    fees::start_sampling(
        &fees,
        upstream_client.clone(),
        config.upstream.join("metrics")?,
        config.fee_interval,
        residency.clone(),
        accepting.clone(),
    );
    let identity: Arc<dyn identity::AgentIdentity> = match &config.ens_verifier {
        Some(endpoint) => Arc::new(identity::HttpIdentity::new(endpoint.clone())?),
        None => Arc::new(identity::NoIdentity),
    };
    let app = Arc::new(App {
        config,
        client,
        upstream_client,
        ledger: Mutex::new(ledger),
        residency,
        fees,
        accepting,
        identity,
    });
    if app.config.facilitated {
        operations::start(&app);
    }
    Ok(app)
}

#[derive(Debug)]
struct ApiError(StatusCode, &'static str);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut response = (self.0, Json(json!({"error": self.1}))).into_response();
        response.headers_mut().insert(
            axum::http::header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        );
        response
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(error: rusqlite::Error) -> Self {
        tracing::error!(%error, "ledger operation failed");
        Self(StatusCode::INTERNAL_SERVER_ERROR, "ledger operation failed")
    }
}

impl From<pricing::PricingError> for ApiError {
    fn from(error: pricing::PricingError) -> Self {
        tracing::error!(%error, "pricing operation failed");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "pricing operation failed",
        )
    }
}

#[derive(serde::Deserialize)]
struct FeeQuery {
    blocks: Option<usize>,
}

async fn fee_history(
    State(app): State<Arc<App>>,
    Query(query): Query<FeeQuery>,
) -> Result<Json<fees::History>, ApiError> {
    let blocks = query.blocks.unwrap_or(20);
    if !(1..=fees::MAX_HISTORY).contains(&blocks) {
        return Err(bad_request("blocks must be between 1 and 1024"));
    }
    Ok(Json(lock_fees(&app)?.history(blocks)?))
}

fn lock_fees(app: &App) -> Result<std::sync::MutexGuard<'_, fees::FeeHistory>, ApiError> {
    app.fees
        .lock()
        .map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "fee history unavailable"))
}

fn bad_request(message: &'static str) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, message)
}

fn pending() -> ApiError {
    ApiError(
        StatusCode::SERVICE_UNAVAILABLE,
        "settlement outcome unknown; reconcile before sending another payment",
    )
}

fn valid_hex(input: &str, bytes: usize) -> bool {
    input.strip_prefix("0x").is_some_and(|body| {
        body.len() == bytes * 2 && body.bytes().all(|byte| byte.is_ascii_hexdigit())
    })
}

fn digest(bytes: &[u8]) -> String {
    hex::encode(Keccak256::digest(bytes))
}

fn encode(value: &Value) -> Result<HeaderValue, ApiError> {
    HeaderValue::from_str(&STANDARD.encode(value.to_string())).map_err(|_| {
        ApiError(
            StatusCode::INTERNAL_SERVER_ERROR,
            "unable to encode payment header",
        )
    })
}

fn signature_header(headers: &HeaderMap) -> Result<&[u8], ApiError> {
    headers
        .get("payment-signature")
        .map(HeaderValue::as_bytes)
        .filter(|value| value.len() <= 8192)
        .ok_or_else(|| bad_request("missing or oversized PAYMENT-SIGNATURE"))
}

struct Authorization {
    proof: String,
    key: String,
    payer: String,
    nonce: String,
    valid_before: u64,
    payload: Value,
}

impl Authorization {
    fn parse(headers: &HeaderMap) -> Result<Self, ApiError> {
        let bytes = STANDARD
            .decode(signature_header(headers)?)
            .map_err(|_| bad_request("invalid base64 payment signature"))?;
        let payload: Value = serde_json::from_slice(&bytes)
            .map_err(|_| bad_request("invalid payment signature JSON"))?;
        Self::from_payload(payload)
    }

    fn from_payload(payload: Value) -> Result<Self, ApiError> {
        let authorization = &payload["payload"]["authorization"];
        let payer = authorization["from"]
            .as_str()
            .filter(|address| valid_hex(address, 20))
            .ok_or_else(|| bad_request("invalid authorization payer"))?
            .to_ascii_lowercase();
        let nonce = authorization["nonce"]
            .as_str()
            .filter(|nonce| valid_hex(nonce, 32))
            .ok_or_else(|| bad_request("invalid authorization nonce"))?
            .to_ascii_lowercase();
        let valid_before = authorization["validBefore"]
            .as_str()
            .and_then(|timestamp| timestamp.parse().ok())
            .ok_or_else(|| bad_request("invalid authorization expiry"))?;
        if payload["x402Version"] != 2
            || !payload["payload"]["signature"]
                .as_str()
                .is_some_and(|signature| valid_hex(signature, 65))
        {
            return Err(bad_request("expected an x402 v2 EIP-3009 signature"));
        }
        Ok(Self {
            proof: digest(payload.to_string().as_bytes()),
            key: format!("{payer}/{nonce}"),
            payer,
            nonce,
            valid_before,
            payload,
        })
    }
}

fn pool_details(app: &App, id: &str, ledger: &Ledger) -> Result<Value, ApiError> {
    if id != app.config.pool.id {
        return Err(ApiError(StatusCode::NOT_FOUND, "pool not found"));
    }
    let readers = ledger.visible_readers(app.config.discovery_delay)?;
    let bucket = match readers {
        0 => "0",
        1 => "1",
        2..=4 => "2-4",
        5..=16 => "5-16",
        _ => "17+",
    };
    let mut details = json!({
        "pool_id": id,
        "content_hash": app.config.pool.content_hash,
        "model": app.config.pool.model,
        "template_version": TEMPLATE,
        "epoch": app.config.pool.epoch,
        "readers_bucket": bucket,
    });
    if app.config.registry.is_some() {
        details["cache_status"] = json!(
            app.residency
                .as_ref()
                .map_or(residency::Residency::Unknown, |observer| observer
                    .residency())
        );
    }
    if let Some(remaining) = lock_fees(app)?.visible_rent_balance(app.config.discovery_delay)? {
        details["rent_balance"] = json!(remaining);
    }
    Ok(details)
}

/// The public document a pool answers from. A reader can hash `document` and compare
/// it with `content_hash` and the registry entry before paying.
fn document_details(pool: &Pool, id: &str) -> Result<Value, ApiError> {
    if id != pool.id {
        return Err(ApiError(StatusCode::NOT_FOUND, "pool not found"));
    }
    Ok(json!({
        "pool_id": pool.id,
        "content_hash": pool.content_hash,
        "model": pool.model,
        "template_version": TEMPLATE,
        "epoch": pool.epoch,
        "bytes": pool.document.len(),
        "document": pool.document,
    }))
}

async fn get_document(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(document_details(&app.config.pool, &id)?))
}

async fn list_pools(State(app): State<Arc<App>>) -> Result<Json<Value>, ApiError> {
    let ledger = app.ledger.lock().await;
    Ok(Json(
        json!({"pools": [pool_details(&app, &app.config.pool.id, &ledger)?]}),
    ))
}

async fn get_pool(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let ledger = app.ledger.lock().await;
    Ok(Json(pool_details(&app, &id, &ledger)?))
}

async fn get_rebate(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    if id != app.config.pool.id {
        return Err(ApiError(StatusCode::NOT_FOUND, "pool not found"));
    }
    let proof = Authorization::parse(&headers)?;
    let ledger = app.ledger.lock().await;
    let receipt = ledger
        .receipt(&proof.key)?
        .filter(|receipt| receipt.proof == proof.proof)
        .ok_or(ApiError(StatusCode::NOT_FOUND, "receipt not found"))?;
    let readers = ledger.readers()?;
    let accrued = pricing::entitlement(app.config.pool.cost, receipt.index, readers)?;
    Ok(Json(json!({
        "pool_id": id,
        "epoch": app.config.pool.epoch,
        "reader_index": receipt.index,
        "prefix_paid": receipt.amount.to_string(),
        "cumulative_rebate": accrued.to_string(),
    })))
}

fn upstream_request(config: &Config, headers: &HeaderMap, body: &Value) -> Result<Value, ApiError> {
    let id = headers
        .get("x-splitfill-pool")
        .map(|header| {
            header
                .to_str()
                .map_err(|_| bad_request("invalid pool header"))
        })
        .transpose()?;
    let body_id = body["splitfill"]["pool_id"].as_str();
    if id.zip(body_id).is_some_and(|(left, right)| left != right) {
        return Err(bad_request("conflicting pool IDs"));
    }
    if id.or(body_id) != Some(config.pool.id.as_str()) {
        return Err(ApiError(StatusCode::NOT_FOUND, "pool not found"));
    }
    if body["model"] != config.pool.model {
        return Err(bad_request(
            "expected the pool model and non-streaming requests",
        ));
    }
    let (question, max_tokens) = read_question(body)?;
    let cite = match &body["splitfill"]["cite"] {
        Value::Null => false,
        Value::Bool(cite) => *cite,
        _ => return Err(bad_request("splitfill.cite must be true or false")),
    };
    let question = if cite {
        format!("{question}{}", citation::CITE_INSTRUCTION)
    } else {
        question.to_owned()
    };
    Ok(json!({
        "model": config.pool.model,
        "messages": [
            {"role": "system", "content": config.pool.document},
            {"role": "user", "content": question}
        ],
        "cache_salt": config.pool.salt,
        "stream": false,
        "max_tokens": max_tokens,
    }))
}

/// One non-streaming user question and its token limit.
fn read_question(body: &Value) -> Result<(&str, u64), ApiError> {
    if !matches!(body["stream"], Value::Null | Value::Bool(false)) {
        return Err(bad_request(
            "expected the pool model and non-streaming requests",
        ));
    }
    let messages = body["messages"]
        .as_array()
        .filter(|messages| messages.len() == 1 && messages[0]["role"] == "user")
        .ok_or_else(|| bad_request("provide one user question"))?;
    let question = messages[0]["content"]
        .as_str()
        .filter(|question| !question.trim().is_empty() && question.len() <= MAX_QUESTION_BYTES)
        .ok_or_else(|| bad_request("provide a nonempty text question of at most 16384 bytes"))?;
    let max_tokens = body
        .get("max_tokens")
        .map(|value| {
            value
                .as_u64()
                .filter(|tokens| (1..=1024).contains(tokens))
                .ok_or_else(|| bad_request("max_tokens must be between 1 and 1024"))
        })
        .transpose()?
        .unwrap_or(128);
    Ok((question, max_tokens))
}

/// The founder's answer for a pool published and read in one payment. `read` is the
/// question as `{model, messages, max_tokens}`; `key` is the payment key.
async fn founder_answer(app: &App, read: &Value, key: &str) -> Result<Value, ApiError> {
    let mut body = read.clone();
    body["splitfill"] = json!({"pool_id": app.config.pool.id});
    let mut request = upstream_request(&app.config, &HeaderMap::new(), &body)?;
    request["messages"][0]["content"] = json!(document_with_reference(
        &app.config.pool.document,
        &digest(key.as_bytes())
    ));
    let started = Instant::now();
    let mut output = post_json(
        &app.upstream_client,
        &app.config.upstream,
        "v1/chat/completions",
        &request,
    )
    .await
    .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "inference unavailable"))?;
    if !output["choices"].is_array() {
        return Err(ApiError(
            StatusCode::BAD_GATEWAY,
            "invalid inference response",
        ));
    }
    output["splitfill"] = json!({
        "pool_id": app.config.pool.id,
        "epoch": app.config.pool.epoch,
        "reader_index": 1,
        "prefix_paid": app.config.pool.cost.to_string(),
        "inference_ms": started.elapsed().as_millis(),
    });
    citation::annotate(&mut output, &app.config.pool);
    Ok(output)
}

fn unix_time() -> Result<u64, ApiError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|time| time.as_secs())
        .map_err(|_| pending())
}

fn terms(
    config: &Config,
    index: u64,
    amount: u128,
    deadline: Option<u64>,
) -> Result<Value, ApiError> {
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
                "poolId": config.pool.id, "epoch": config.pool.epoch, "index": index.to_string(),
                "cost": config.pool.cost.to_string(), "vault": config.vault,
            }
        },
    });
    if let Some(expiry) = deadline {
        let scope = format!(
            "splitfill-quote:{}:{}:{index}:{amount}:{expiry}",
            config.pool.id, config.pool.epoch
        );
        let mut mac =
            Hmac::<Sha256>::new_from_slice(config.salt_secret.as_bytes()).map_err(|_| pending())?;
        mac.update(scope.as_bytes());
        let tag = hex::encode(mac.finalize().into_bytes());
        terms["extra"]["splitfill"]["noncePrefix"] = json!(format!("0x{}", &tag[..32]));
        terms["extra"]["splitfill"]["quoteExpiresAt"] = json!(expiry);
    }
    Ok(terms)
}

fn challenge(
    config: &Config,
    requirements: Value,
    index: u64,
    amount: u128,
    residency: Option<residency::Residency>,
) -> Result<Response, ApiError> {
    let payment = json!({
        "x402Version": 2,
        "error": "PAYMENT-SIGNATURE required with current terms",
        "resource": {"url": config.resource.as_str(), "description": "SplitFill document read", "mimeType": "application/json"},
        "accepts": [requirements],
    });
    let quote = json!({
        "pool_id": config.pool.id,
        "epoch": config.pool.epoch,
        "cache_status": residency.unwrap_or(residency::Residency::Unknown),
        "standalone_prefix_price": config.pool.cost.to_string(),
        "authorization_ttl_seconds": QUOTE_TIMEOUT_SECONDS,
        "quote_expires_at": payment["accepts"][0]["extra"]["splitfill"]["quoteExpiresAt"],
        "n_next": index,
        "prefix_price": amount.to_string(),
        "suffix_price_per_token": "0",
        "decode_price_per_token": "0",
        "max_amount": amount.to_string(),
    });
    let mut response = (StatusCode::PAYMENT_REQUIRED, Json(quote)).into_response();
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert("payment-required", encode(&payment)?);
    Ok(response)
}

fn result(receipt: Receipt) -> Result<Response, ApiError> {
    let mut response = Json(receipt.output).into_response();
    response
        .headers_mut()
        .insert("payment-response", encode(&receipt.settlement)?);
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    Ok(response)
}

async fn post_json(
    client: &Client,
    base: &Url,
    route: &str,
    body: &Value,
) -> Result<Value, reqwest::Error> {
    client
        .post(format!("{}{route}", base.as_str()))
        .json(body)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await
}

fn document_with_reference(document: &str, reference: &str) -> String {
    format!("{document}\n\nRequest reference: {reference}")
}

async fn tokenize_public_prefix(client: &Client, config: &Config) -> Result<Vec<u32>, BoxError> {
    #[derive(serde::Deserialize)]
    struct Tokens {
        tokens: Vec<u32>,
    }

    let url = config.upstream.join("tokenize")?;
    let mut public = Vec::new();
    for (index, content) in [
        config.pool.document.clone(),
        document_with_reference(&config.pool.document, &"0".repeat(64)),
    ]
    .into_iter()
    .enumerate()
    {
        let response: Tokens = client
            .post(url.clone())
            .json(&json!({
                "model": config.pool.model,
                "messages": [{"role": "system", "content": content}],
            }))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        if index == 0 {
            public = response.tokens;
        } else {
            let shared = public
                .iter()
                .zip(&response.tokens)
                .take_while(|(left, right)| left == right)
                .count();
            public.truncate(shared / residency::BLOCK_SIZE * residency::BLOCK_SIZE);
        }
    }
    Ok(public)
}

#[tracing::instrument(skip_all, fields(pool_id = %app.config.pool.id, epoch = app.config.pool.epoch))]
async fn chat(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let config = &app.config;
    let async_requested = config.facilitated
        && headers
            .get("prefer")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| {
                value
                    .split(',')
                    .any(|part| part.trim().eq_ignore_ascii_case("respond-async"))
            });
    let request = upstream_request(config, &headers, &body)?;
    let request_hash = digest(request.to_string().as_bytes());
    let mut ledger = app.ledger.lock().await;

    let payment = if headers.contains_key("payment-signature") {
        let authorization = Authorization::parse(&headers)?;
        if let Some(receipt) = ledger.receipt(&authorization.key)? {
            if receipt.proof != authorization.proof || receipt.request_hash != request_hash {
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "payment already bound to another request",
                ));
            }
            return result(receipt);
        }
        if ledger.async_status(&authorization.proof)? == Some(true) {
            return Err(operations::expired());
        }
        Some(authorization)
    } else {
        None
    };
    if let Some(authorization) = &payment
        && let Some((proof, hash, index, amount)) = ledger.pending(&authorization.key)?
    {
        if proof != authorization.proof || hash != request_hash {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "payment already bound to another request",
            ));
        }
        if ledger.async_status(&authorization.proof)?.is_some() {
            return operations::accepted(&app, authorization);
        }
        if config.facilitated {
            let body = facilitator_request(authorization, &authorization.payload["accepted"]);
            let response = post_json(&app.client, &config.facilitator, "reconcile", &body)
                .await
                .map_err(|_| pending())?;
            if response["settlementStatus"] == "expired_unpaid" {
                ledger.expire(&authorization.key)?;
                return Err(ApiError(
                    StatusCode::CONFLICT,
                    "authorization expired without a settled transfer",
                ));
            }
            let receipt =
                confirmed_facilitated(&app, authorization, index, &amount, &response).await?;
            return result(ledger.complete(&authorization.key, &receipt)?);
        }
        // Read the block before searching its logs so an expired authorization
        // cannot be cleared while an earlier valid transaction is still mining.
        let latest = rpc(&app, "eth_getBlockByNumber", json!(["latest", false])).await?;
        let timestamp = latest["timestamp"]
            .as_str()
            .and_then(|value| value.strip_prefix("0x"))
            .and_then(|value| u64::from_str_radix(value, 16).ok())
            .ok_or_else(pending)?;
        if let Some(receipt) = confirmed_payment(&app, authorization, index, &amount).await? {
            return result(ledger.complete(&authorization.key, &receipt)?);
        }
        if timestamp >= authorization.valid_before {
            ledger.expire(&authorization.key)?;
            return Err(ApiError(
                StatusCode::CONFLICT,
                "authorization expired without a recorded read",
            ));
        }
        return Err(pending());
    }
    if !app.accepting.load(Ordering::Acquire) {
        return Err(ApiError(StatusCode::GONE, "pool epoch is closed"));
    }
    if let Some(registry) = &config.registry
        && !market::is_active(&app, registry).await?
    {
        return Err(ApiError(StatusCode::GONE, "pool epoch is closed on chain"));
    }
    if ledger.has_pending()? {
        return Err(pending());
    }
    if lock_fees(&app)?.exhausted()? {
        return Err(ApiError(StatusCode::GONE, "pool rent balance exhausted"));
    }

    let index = ledger.readers()? + 1;
    let amount = pricing::payment(config.pool.cost, index)?;
    let mut deadline = None;
    let mut expiry_matches = true;
    if config.registry.is_some() {
        let now = unix_time()?;
        let maximum = now.saturating_add(QUOTE_TIMEOUT_SECONDS);
        let offered = payment.as_ref().and_then(|payment| {
            payment.payload["accepted"]["extra"]["splitfill"]["quoteExpiresAt"].as_u64()
        });
        deadline = Some(
            offered
                .filter(|&expiry| now < expiry && expiry <= maximum)
                .unwrap_or(maximum),
        );
        expiry_matches = payment
            .as_ref()
            .is_none_or(|payment| deadline == offered && Some(payment.valid_before) == deadline);
    }
    let requirements = terms(config, index, amount, deadline)?;
    let Some(payment) = payment else {
        return challenge(
            config,
            requirements,
            index,
            amount,
            app.residency.as_ref().map(|observer| observer.residency()),
        );
    };
    let nonce_matches = requirements["extra"]["splitfill"]["noncePrefix"]
        .as_str()
        .is_none_or(|prefix| payment.nonce.starts_with(prefix));
    if !expiry_matches || !nonce_matches || payment.payload["accepted"] != requirements {
        return challenge(
            config,
            requirements,
            index,
            amount,
            app.residency.as_ref().map(|observer| observer.residency()),
        );
    }
    if ledger.has_reader(&payment.payer)? {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "reader already joined this epoch",
        ));
    }
    let authorization = &payment.payload["payload"]["authorization"];
    if authorization["value"].as_str() != Some(amount.to_string().as_str())
        || !authorization["to"]
            .as_str()
            .is_some_and(|address| address.eq_ignore_ascii_case(&config.pay_to))
    {
        return Err(bad_request(
            "authorization does not match the current price or recipient",
        ));
    }

    let facilitator_body = facilitator_request(&payment, &requirements);
    let verification = post_json(
        &app.client,
        &config.facilitator,
        "verify",
        &facilitator_body,
    )
    .await
    .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "payment verification unavailable"))?;
    if verification["isValid"] != true
        || !verification["payer"]
            .as_str()
            .is_some_and(|payer| payer.eq_ignore_ascii_case(&payment.payer))
    {
        return Err(ApiError(
            StatusCode::PAYMENT_REQUIRED,
            "payment verification failed",
        ));
    }

    let account_chain_id = config
        .network
        .strip_prefix("eip155:")
        .and_then(|chain| chain.parse::<u64>().ok())
        .unwrap_or_default();
    let verified_name = if let Some(claimed_name) = headers
        .get("x-splitfill-name")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.len() <= 253)
    {
        match app
            .identity
            .verify(&identity::NameClaim {
                name: claimed_name.to_owned(),
                account: payment.payer.clone(),
                account_chain_id,
            })
            .await
        {
            Ok(name) => name,
            Err(error) => {
                tracing::warn!(%error, "ENS identity check unavailable");
                None
            }
        }
    } else {
        None
    };

    let mut request = request;
    // Place a unique reference before the question. Identical private suffixes
    // from different authorizations then have different cache block ancestors.
    let reference = digest(payment.key.as_bytes());
    request["messages"][0]["content"] =
        json!(document_with_reference(&config.pool.document, &reference));
    let residency = app.residency.as_ref().map(|observer| observer.residency());
    let inference_started = Instant::now();
    let mut output = post_json(
        &app.upstream_client,
        &config.upstream,
        "v1/chat/completions",
        &request,
    )
    .await
    .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "inference unavailable"))?;
    if !output["choices"].is_array() {
        return Err(ApiError(
            StatusCode::BAD_GATEWAY,
            "invalid inference response",
        ));
    }
    output["splitfill"] = json!({
        "pool_id": config.pool.id,
        "epoch": config.pool.epoch,
        "reader_index": index,
        "prefix_paid": amount.to_string(),
        "inference_ms": inference_started.elapsed().as_millis(),
    });
    citation::annotate(&mut output, &config.pool);
    if let Some(residency) = residency {
        output["splitfill"]["cache_residency_before"] = json!(residency);
    }
    if let Some(name) = verified_name {
        output["splitfill"]["verified_name"] = json!(name);
    }
    let reserved = if async_requested {
        ledger.queue(&payment, &request_hash, index, amount, &output)?
    } else {
        ledger.reserve(&payment, &request_hash, index, amount, &output)?
    };
    if !reserved {
        if lock_fees(&app)?.exhausted()? {
            return Err(ApiError(StatusCode::GONE, "pool rent balance exhausted"));
        }
        return Err(ApiError(
            StatusCode::CONFLICT,
            "price changed before settlement",
        ));
    }
    if async_requested {
        return operations::accepted(&app, &payment);
    }
    let settlement = post_json(
        &app.client,
        &config.facilitator,
        "settle",
        &facilitator_body,
    )
    .await
    .map_err(|_| pending())?;
    if config.facilitated {
        let confirmed =
            confirmed_facilitated(&app, &payment, index, &amount.to_string(), &settlement).await?;
        return result(ledger.complete(&payment.key, &confirmed)?);
    }
    if settlement["success"] != true
        || settlement["network"] != config.network
        || !settlement["transaction"]
            .as_str()
            .is_some_and(|hash| valid_hex(hash, 32))
        || !settlement["payer"]
            .as_str()
            .is_some_and(|payer| payer.eq_ignore_ascii_case(&payment.payer))
    {
        tracing::error!(
            transaction = settlement["transaction"].as_str(),
            "settlement requires reconciliation"
        );
        return Err(pending());
    }
    let confirmed = confirmed_payment(&app, &payment, index, &amount.to_string())
        .await?
        .ok_or_else(pending)?;
    if confirmed["transaction"] != settlement["transaction"] {
        return Err(pending());
    }
    let receipt = ledger.complete(&payment.key, &confirmed)?;
    result(receipt)
}

fn facilitator_request(payment: &Authorization, requirements: &Value) -> Value {
    json!({
        "x402Version": 2,
        "paymentPayload": payment.payload,
        "paymentRequirements": requirements,
    })
}

async fn confirmed_facilitated(
    app: &App,
    authorization: &Authorization,
    index: u64,
    amount: &str,
    response: &Value,
) -> Result<Value, ApiError> {
    let read_price: u128 = amount.parse().map_err(|_| pending())?;
    confirmed_record(app, authorization, index, amount, read_price, response).await
}

/// Checks a bridge answer against the vault receipt. `paid` is the transfer, `recorded`
/// the read price in the vault. They differ only when one payment also carried a publish fee.
async fn confirmed_record(
    app: &App,
    authorization: &Authorization,
    index: u64,
    paid: &str,
    read_price: u128,
    response: &Value,
) -> Result<Value, ApiError> {
    if response["success"] != true
        || response["network"] != app.config.network
        || response["amount"] != paid
        || !response["payer"]
            .as_str()
            .is_some_and(|payer| payer.eq_ignore_ascii_case(&authorization.payer))
    {
        return Err(pending());
    }
    let transfer = response["transaction"]
        .as_str()
        .filter(|hash| valid_hex(hash, 32))
        .ok_or_else(pending)?;
    let anchor = response["vaultTransaction"]
        .as_str()
        .filter(|hash| valid_hex(hash, 32))
        .ok_or_else(pending)?;
    let receipt = rpc(app, "eth_getTransactionReceipt", json!([anchor])).await?;
    if receipt["status"] != "0x1" || receipt["transactionHash"] != anchor {
        return Err(pending());
    }
    let payer_topic = format!("0x{:0>64}", &authorization.payer[2..]);
    let linked = json!([
        format!(
            "0x{}",
            digest(b"FacilitatedPaymentRecorded(bytes32,address,bytes32)")
        ),
        transfer,
        payer_topic,
        authorization.nonce,
    ]);
    let recorded = json!([
        format!(
            "0x{}",
            digest(b"AuthorizationRecorded(bytes32,address,bytes32,uint256,uint64,uint128)")
        ),
        authorization.nonce,
        payer_topic,
        app.config.pool.id,
    ]);
    let record_data = format!(
        "0x{:064x}{index:064x}{read_price:064x}",
        app.config.pool.epoch
    );
    let logs = receipt["logs"].as_array().ok_or_else(pending)?;
    let matches = |topics: &Value, data: &str| {
        logs.iter()
            .filter(|log| {
                log["address"]
                    .as_str()
                    .is_some_and(|address| address.eq_ignore_ascii_case(&app.config.vault))
                    && log["removed"].as_bool() != Some(true)
                    && log["topics"] == *topics
                    && log["data"] == data
            })
            .count()
            == 1
    };
    if !matches(&linked, "0x") || !matches(&recorded, &record_data) {
        return Err(pending());
    }
    Ok(json!({
        "success": true, "network": app.config.network,
        "transaction": transfer, "vaultTransaction": anchor,
        "payer": authorization.payer, "amount": paid,
    }))
}

async fn confirmed_payment(
    app: &App,
    authorization: &Authorization,
    index: u64,
    amount: &str,
) -> Result<Option<Value>, ApiError> {
    let topic = format!(
        "0x{}",
        digest(b"AuthorizationRecorded(bytes32,address,bytes32,uint256,uint64,uint128)")
    );
    let payer_topic = format!("0x{:0>64}", &authorization.payer[2..]);
    let amount: u128 = amount.parse().map_err(|_| pending())?;
    let expected_data = format!("0x{:064x}{index:064x}{amount:064x}", app.config.pool.epoch);
    let response = rpc(
        app,
        "eth_getLogs",
        json!([{
            "address": app.config.vault,
            "fromBlock": "earliest",
            "toBlock": "latest",
            "topics": [topic, authorization.nonce, payer_topic, app.config.pool.id],
        }]),
    )
    .await?;
    let event = match response.as_array().ok_or_else(pending)?.as_slice() {
        [] => return Ok(None),
        [event] => event,
        _ => return Err(pending()),
    };
    if event["removed"] != false || event["data"] != expected_data {
        return Err(pending());
    }
    let transaction = event["transactionHash"]
        .as_str()
        .filter(|hash| valid_hex(hash, 32))
        .ok_or_else(pending)?;
    Ok(Some(json!({
        "success": true,
        "network": app.config.network,
        "transaction": transaction,
        "payer": authorization.payer,
        "amount": amount.to_string(),
    })))
}

async fn rpc(app: &App, method: &str, params: Value) -> Result<Value, ApiError> {
    let response: Value = app
        .client
        .post(app.config.rpc.clone())
        .json(&json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}))
        .send()
        .await
        .map_err(|_| pending())?
        .error_for_status()
        .map_err(|_| pending())?
        .json()
        .await
        .map_err(|_| pending())?;
    response
        .get("result")
        .filter(|value| !value.is_null())
        .cloned()
        .ok_or_else(pending)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_identity_matches_sdk_golden_vectors() {
        let source = include_str!("../../fixtures/canonicalization/pool-ids.json");
        let vectors: Vec<Value> = serde_json::from_str(source).unwrap();
        for vector in vectors {
            let model = vector["model"].as_str().unwrap();
            let document = if let Some(file) = vector["document_file"].as_str() {
                assert_eq!(file, "../docs/filing.txt");
                DOCUMENT
            } else {
                vector["document"].as_str().unwrap()
            };
            let actual = format!("0x{}", hex::encode(hash_pool_id(model, document).unwrap()));
            assert_eq!(actual, vector["expected"].as_str().unwrap());
        }
    }

    #[tokio::test]
    async fn upstream_key_is_sent_to_the_inference_host_only() {
        use axum::{Router, routing::get};
        use tokio::net::TcpListener;

        let app = Router::new().route(
            "/echo",
            get(|headers: HeaderMap| async move {
                headers
                    .get("authorization")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or("none")
                    .to_owned()
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let url = format!("http://{addr}/echo");

        // The client for the inference host carries the key.
        let upstream = http_client(Some("secret-key")).unwrap();
        let sent = upstream
            .get(&url)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(sent, "Bearer secret-key");

        // The client for the facilitator and RPC never does.
        let plain = http_client(None).unwrap();
        let sent = plain.get(&url).send().await.unwrap().text().await.unwrap();
        assert_eq!(sent, "none");

        // A key that cannot be a header value is refused at startup.
        assert!(http_client(Some("bad\nkey")).is_err());
    }

    #[test]
    fn document_endpoint_serves_the_hashed_text() {
        let pool = Pool::new("mock".into(), b"test", 100).unwrap();
        let details = document_details(&pool, &pool.id).unwrap();
        let text = details["document"].as_str().unwrap();
        assert_eq!(text, DOCUMENT.trim());
        assert_eq!(details["bytes"], text.len());
        assert_eq!(
            details["content_hash"],
            format!("0x{}", digest(text.as_bytes()))
        );
        assert_eq!(
            details["pool_id"],
            format!("0x{}", hex::encode(hash_pool_id("mock", text).unwrap()))
        );
        let missing = document_details(&pool, "0xother").unwrap_err();
        assert_eq!(missing.0, StatusCode::NOT_FOUND);
    }

    #[test]
    fn pooled_request_uses_only_server_cache_controls() {
        let url = Url::parse("http://127.0.0.1/").unwrap();
        let config = Config {
            pool: Pool::new("mock".into(), b"test", 100).unwrap(),
            database: ":memory:".into(),
            upstream: url.clone(),
            upstream_key: None,
            facilitator: url.clone(),
            rpc: url.clone(),
            resource: url,
            vault: "vault".into(),
            network: "eip155:31337".into(),
            facilitated: false,
            asset: "asset".into(),
            pay_to: "operator".into(),
            token_name: "test token".into(),
            token_version: "2".into(),
            discovery_delay: 0,
            kv_events: None,
            kv_topic: String::new(),
            fee_initial: 1000,
            fee_interval: 5,
            rent_initial: None,
            salt_secret: String::new(),
            registry: None,
            ens_verifier: None,
        };
        let body = json!({
            "model": "mock",
            "messages": [{"role": "user", "content": "What did the company report?"}],
            "splitfill": {"pool_id": config.pool.id},
            "cache_salt": "client-supplied",
            "kv_transfer_params": {"remote_prefill_cached_tokens": 500},
            "cached_tokens": 500,
            "priority": -100
        });
        let request = upstream_request(&config, &HeaderMap::new(), &body).unwrap();
        assert_eq!(request["cache_salt"], config.pool.salt);
        assert_eq!(request["messages"][0]["content"], DOCUMENT.trim());
        assert_eq!(request["messages"][1], body["messages"][0]);
        for key in [
            "kv_transfer_params",
            "cached_tokens",
            "priority",
            "splitfill",
        ] {
            assert!(request.get(key).is_none(), "{key}");
        }

        let original = terms(&config, 1, 100, Some(1000)).unwrap();
        let mut next_epoch = config.clone();
        next_epoch.pool.epoch = 2;
        let next = terms(&next_epoch, 1, 100, Some(1000)).unwrap();
        assert_ne!(
            original["extra"]["splitfill"]["noncePrefix"],
            next["extra"]["splitfill"]["noncePrefix"],
        );
    }
}
