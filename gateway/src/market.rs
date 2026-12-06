use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path as FilePath, PathBuf},
    sync::{Arc, atomic::Ordering},
};

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::Response,
    routing::{delete, get, post},
};
use hmac::Mac;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::RwLock;

use super::{
    ApiError, App, BoxError, CHAT, Config, Hmac, Pool, Sha256, bad_request, build_app, chat,
    fee_history, get_rebate, hash_pool_id, pending, pool_details, rpc, valid_hex,
};

mod publish;

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Listing {
    model: String,
    document: String,
    epoch: u64,
    /// Set when a user published the pool through `POST /v1/pools`. Absent for the operator's own pools.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    publisher: Option<Publisher>,
    /// Set when the operator published the pool from its library of public specs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    library: Option<LibraryEntry>,
}

/// One section of a public spec the operator publishes itself, such as the Specification
/// section of EIP-7702. Written by `serving/eip_library.py`.
#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct LibraryEntry {
    /// `EIP` or `ERC`.
    collection: String,
    number: u32,
    title: String,
    /// The section heading, or `Opening` for the text before the first heading.
    section: String,
    /// A lowercase slug of `section`, for lookups.
    slug: String,
    /// The canonical page, such as https://eips.ethereum.org/EIPS/eip-7702.
    source: String,
    /// The spec's status when published, such as `Final`. It can change later.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    /// The commit of the spec repository the text came from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    /// Where the section sits in the spec, from 0, so sections list in reading order.
    #[serde(default)]
    position: u32,
}

impl LibraryEntry {
    fn valid(&self) -> bool {
        let short = |text: &str, max: usize| !text.trim().is_empty() && text.len() <= max;
        matches!(self.collection.as_str(), "EIP" | "ERC")
            && self.number > 0
            && short(&self.title, 200)
            && short(&self.section, 200)
            && short(&self.slug, 200)
            && self
                .slug
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            && self.source.len() <= 200
            && self.source.starts_with("https://")
            && self
                .status
                .as_deref()
                .is_none_or(|status| short(status, 40))
            && self
                .version
                .as_deref()
                .is_none_or(|version| short(version, 64))
    }

    fn public(&self) -> Value {
        json!({
            "collection": self.collection,
            "number": self.number,
            "id": format!("{}-{}", self.collection, self.number),
            "title": self.title,
            "section": self.section,
            "slug": self.slug,
            "source": self.source,
            "status": self.status,
            "version": self.version,
            "position": self.position,
            "reviewed": true,
            "label": format!(
                "{}-{} {}, {}, published by the operator",
                self.collection, self.number, self.title, self.section
            ),
        })
    }
}

/// Who published a pool. Nothing here is reviewed: the wallet only signed that the text is public.
#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Publisher {
    address: String,
    /// An ENS name the gateway's verifier confirmed for `address` at publish time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    /// A label the publisher supplied. Never fetched or checked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    published_at: u64,
    fee_transaction: String,
}

impl Publisher {
    fn public(&self) -> Value {
        let who = self.name.as_deref().unwrap_or(&self.address);
        json!({
            "address": self.address,
            "name": self.name,
            "source": self.source,
            "published_at": self.published_at,
            "reviewed": false,
            "label": format!("published by {who}, unreviewed"),
        })
    }
}

#[derive(Default)]
struct Catalog {
    listings: Vec<Listing>,
    pools: BTreeMap<String, BTreeMap<u64, Arc<App>>>,
    /// User-published pools, by pool ID. A rollover by the operator keeps the label.
    publishers: BTreeMap<String, Publisher>,
    /// The operator's library pools, by pool ID. A rollover keeps the entry.
    library: BTreeMap<String, LibraryEntry>,
}

struct Market {
    template: Config,
    path: PathBuf,
    admin: String,
    catalog: RwLock<Catalog>,
    publishing: Option<publish::Publishing>,
}

#[derive(Default, Deserialize)]
struct Filter {
    model: Option<String>,
    content_hash: Option<String>,
    /// A library spec number. EIPs and ERCs share one number space.
    eip: Option<u32>,
}

impl Listing {
    async fn build(&self, template: &Config, path: &FilePath) -> Result<Arc<App>, BoxError> {
        if self.epoch == 0
            || self.model.trim().is_empty()
            || self.model.len() > 128
            || self.document.trim().is_empty()
            || self.document.len() > 256 * 1024
        {
            return Err("invalid model, document, or epoch".into());
        }
        if self.publisher.is_some() && self.library.is_some()
            || self.library.as_ref().is_some_and(|entry| !entry.valid())
        {
            return Err("invalid library entry".into());
        }
        let mut config = template.clone();
        config.pool = Pool::from_document(
            self.model.clone(),
            &self.document,
            template.salt_secret.as_bytes(),
            template.pool.cost,
            self.epoch,
        )?;
        config.pool.source = self.citation_source();
        config.database = path.join(format!("{}-{}.sqlite3", config.pool.id, self.epoch));
        build_app(config).await
    }

    /// What answers from this pool cite as their source.
    fn citation_source(&self) -> Option<Value> {
        if let Some(entry) = &self.library {
            return Some(json!({
                "library": format!("{}-{}", entry.collection, entry.number),
                "title": entry.title,
                "section": entry.section,
                "source": entry.source,
                "reviewed": true,
            }));
        }
        self.publisher.as_ref().map(|publisher| {
            json!({
                "source": publisher.source,
                "source_checked": false,
                "reviewed": false,
            })
        })
    }
}

pub(super) async fn router(mut template: Config, path: PathBuf) -> Result<Router, BoxError> {
    let admin = std::env::var("SPLITFILL_MARKET_ADMIN_TOKEN")?;
    if admin.len() < 32 {
        return Err("SPLITFILL_MARKET_ADMIN_TOKEN must contain at least 32 bytes".into());
    }
    let registry = std::env::var("SPLITFILL_REGISTRY")?;
    if !valid_hex(&registry, 20) {
        return Err("invalid SPLITFILL_REGISTRY".into());
    }
    template.registry = Some(registry);
    fs::create_dir_all(&path)?;
    let mut catalog = Catalog::default();
    let listings: Vec<Listing> = match fs::read(path.join("catalog.json")) {
        Ok(data) => serde_json::from_slice(&data)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    for listing in listings {
        let app = listing.build(&template, &path).await?;
        if let Some(publisher) = &listing.publisher {
            catalog
                .publishers
                .insert(app.config.pool.id.clone(), publisher.clone());
        }
        if let Some(entry) = &listing.library {
            catalog
                .library
                .insert(app.config.pool.id.clone(), entry.clone());
        }
        let epochs = catalog.pools.entry(app.config.pool.id.clone()).or_default();
        if let Some((last, previous)) = epochs.last_key_value() {
            if listing.epoch <= *last {
                return Err("persisted pool epochs are out of order".into());
            }
            retire(previous);
        }
        epochs.insert(listing.epoch, app);
        catalog.listings.push(listing);
    }
    let publishing = publish::Publishing::load(&template, &path)?;
    let market = Arc::new(Market {
        template,
        path,
        admin,
        catalog: RwLock::new(catalog),
        publishing,
    });
    publish::resume_pending(&market).await?;
    Ok(Router::new()
        .route("/healthz", get(|| async { StatusCode::NO_CONTENT }))
        .route(
            "/v1/pools",
            get(pools)
                .post(publish::create)
                .layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route("/v1/pools/{id}", get(details))
        .route("/v1/pools/{id}/document", get(document))
        .route("/v1/pools/{id}/rebate", get(rebate))
        .route("/v1/fees", get(fees))
        .route(CHAT, post(chat_or_publish))
        .route(super::operations::PATH, get(operation))
        .route("/v1/operator/status", get(operator_status))
        .route(
            "/v1/operator/pools",
            post(publish).layer(DefaultBodyLimit::max(300 * 1024)),
        )
        .route("/v1/operator/pools/{id}", delete(unpublish))
        .with_state(market))
}

fn retire(app: &App) {
    app.accepting.store(false, Ordering::Release);
    if let Some(observer) = &app.residency {
        observer.stop();
    }
}

fn catalog_error(error: impl std::fmt::Display) -> ApiError {
    tracing::error!(%error, "market catalog operation failed");
    ApiError(
        StatusCode::SERVICE_UNAVAILABLE,
        "market catalog unavailable",
    )
}

fn require_operator(headers: &HeaderMap, admin: &str) -> Result<(), ApiError> {
    let supplied = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or_default();
    let mut tag = Hmac::<Sha256>::new_from_slice(admin.as_bytes()).map_err(catalog_error)?;
    tag.update(b"splitfill operator");
    let expected = tag.finalize().into_bytes();
    let mut presented =
        Hmac::<Sha256>::new_from_slice(supplied.as_bytes()).map_err(catalog_error)?;
    presented.update(b"splitfill operator");
    presented
        .verify_slice(&expected)
        .map_err(|_| ApiError(StatusCode::UNAUTHORIZED, "operator authorization required"))?;
    Ok(())
}

async fn operator_status(
    State(market): State<Arc<Market>>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    require_operator(&headers, &market.admin)?;
    let apps: Vec<_> = market
        .catalog
        .read()
        .await
        .pools
        .values()
        .flat_map(|epochs| epochs.values().cloned())
        .collect();
    let mut pending_total = 0;
    let mut oldest = 0;
    for app in apps {
        let (count, age) = app.ledger.lock().await.pending_stats()?;
        pending_total += count;
        oldest = oldest.max(age);
    }
    Ok(Json(
        json!({ "pending": pending_total, "oldest_pending_seconds": oldest }),
    ))
}

async fn publish(
    State(market): State<Arc<Market>>,
    headers: HeaderMap,
    Json(listing): Json<Listing>,
) -> Result<Json<Value>, ApiError> {
    require_operator(&headers, &market.admin)?;
    Ok(Json(add_listing(&market, listing, None).await?))
}

/// Add a registered pool epoch to the catalog. Shared by the operator and user publishing.
/// With `founder`, reader 1 already paid and is recorded in the vault: the new ledger
/// records it before the pool is listed, so nobody else is ever quoted reader 1.
async fn add_listing(
    market: &Market,
    listing: Listing,
    founder: Option<&publish::Founder>,
) -> Result<Value, ApiError> {
    let id = format!(
        "0x{}",
        hex::encode(hash_pool_id(&listing.model, &listing.document).map_err(catalog_error)?)
    );
    let mut catalog = market.catalog.write().await;
    let previous = catalog
        .pools
        .get(&id)
        .and_then(|epochs| epochs.last_key_value())
        .map(|(_, app)| app.clone());
    let old_ledger = match &previous {
        Some(old) => {
            let ledger = old.ledger.lock().await;
            if listing.epoch == old.config.pool.epoch {
                return pool_details(old, &id, &ledger);
            }
            if old.config.pool.epoch.checked_add(1) != Some(listing.epoch) {
                return Err(bad_request("publish the next epoch in sequence"));
            }
            if ledger.has_pending()? {
                return Err(pending());
            }
            Some(ledger)
        }
        None => None,
    };
    // A rollover keeps the pool's library entry or publisher, so the new epoch's
    // answers cite the same source and the catalog file records it.
    let mut listing = listing;
    if listing.library.is_none() && listing.publisher.is_none() {
        listing.library = catalog.library.get(&id).cloned();
        listing.publisher = catalog.publishers.get(&id).cloned();
    }
    let app = listing
        .build(&market.template, &market.path)
        .await
        .map_err(catalog_error)?;
    let registry = market.template.registry.as_deref().ok_or_else(pending)?;
    validate_registry(&app, registry).await?;
    if let Some(founder) = founder {
        founder.record(&app).await?;
    }

    let publisher = listing.publisher.clone();
    let entry = listing.library.clone();
    let mut listings = catalog.listings.clone();
    listings.push(listing);
    write_catalog(&market.path, &listings).map_err(catalog_error)?;
    if let Some(old) = &previous {
        retire(old);
    }
    drop(old_ledger);
    catalog.listings = listings;
    catalog
        .pools
        .entry(id.clone())
        .or_default()
        .insert(app.config.pool.epoch, app.clone());
    if let Some(publisher) = publisher {
        catalog.publishers.insert(id.clone(), publisher);
    }
    if let Some(entry) = entry {
        catalog.library.insert(id.clone(), entry);
    }
    let ledger = app.ledger.lock().await;
    let mut details = pool_details(&app, &id, &ledger)?;
    label(&mut details, &catalog, &id);
    Ok(details)
}

/// Mark a user-published pool, or a library pool, as such in every public view of it.
fn label(details: &mut Value, catalog: &Catalog, id: &str) {
    if let Some(publisher) = catalog.publishers.get(id) {
        details["published_by"] = publisher.public();
    }
    if let Some(entry) = catalog.library.get(id) {
        details["library"] = entry.public();
    }
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Unpublish {
    #[serde(default)]
    block: bool,
}

/// Stop serving a pool. Loopback only, with the operator token. With `?block=true` the
/// content hash also goes on the publish blocklist, so nobody can publish it again.
async fn unpublish(
    State(market): State<Arc<Market>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<Unpublish>,
) -> Result<Json<Value>, ApiError> {
    require_operator(&headers, &market.admin)?;
    let mut catalog = market.catalog.write().await;
    let epochs = catalog.pools.get(&id).ok_or_else(missing_pool)?;
    for app in epochs.values() {
        if app.ledger.lock().await.has_pending()? {
            return Err(pending());
        }
    }
    let content_hash = epochs
        .last_key_value()
        .map(|(_, app)| app.config.pool.content_hash.clone())
        .ok_or_else(missing_pool)?;
    if query.block {
        market
            .publishing
            .as_ref()
            .ok_or_else(|| bad_request("no publish blocklist is configured"))?
            .block(&content_hash)?;
    }
    let mut listings = Vec::with_capacity(catalog.listings.len());
    for listing in &catalog.listings {
        let listed = hash_pool_id(&listing.model, &listing.document).map_err(catalog_error)?;
        if format!("0x{}", hex::encode(listed)) != id {
            listings.push(listing.clone());
        }
    }
    write_catalog(&market.path, &listings).map_err(catalog_error)?;
    let removed = catalog.pools.remove(&id).unwrap_or_default();
    for app in removed.values() {
        retire(app);
    }
    catalog.listings = listings;
    let published = catalog.publishers.remove(&id).is_some();
    catalog.library.remove(&id);
    Ok(Json(json!({
        "pool_id": id,
        "removed_epochs": removed.len(),
        "was_user_published": published,
        "blocked": query.block,
        "note": "The gateway no longer lists or serves this pool. The registry entry and \
                 the vault stay on chain, and readers can still claim their rebates. Call \
                 endEpoch with the operator key to close the epoch on chain.",
    })))
}

fn write_catalog(path: &FilePath, listings: &[Listing]) -> Result<(), BoxError> {
    let draft = path.join("catalog.tmp");
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .open(&draft)?;
    serde_json::to_writer(&mut file, listings)?;
    file.flush()?;
    file.sync_all()?;
    fs::rename(draft, path.join("catalog.json"))?;
    File::open(path)?.sync_all()?;
    Ok(())
}

async fn validate_registry(app: &App, registry: &str) -> Result<(), ApiError> {
    let vault = contract_read(app, &app.config.vault, "registry()", "").await?;
    if vault.len() != 64
        || !vault
            .get(24..)
            .is_some_and(|value| value.eq_ignore_ascii_case(&registry[2..]))
    {
        return Err(bad_request("registry does not match the configured vault"));
    }
    let metadata = contract_read(app, registry, "pools(bytes32)", &app.config.pool.id[2..]).await?;
    if metadata.get(..64) != Some(&app.config.pool.content_hash[2..])
        || registered_model(&metadata).as_deref() != Some(&app.config.pool.model)
        || !is_active(app, registry).await?
    {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "registered document or active epoch does not match",
        ));
    }
    Ok(())
}

fn registered_model(data: &str) -> Option<String> {
    // pools returns (bytes32, string, string, uint256, bool).
    let offset = usize::from_str_radix(data.get(128..192)?, 16)
        .ok()?
        .checked_mul(2)?;
    let start = offset.checked_add(64)?;
    let length = usize::from_str_radix(data.get(offset..start)?, 16)
        .ok()?
        .checked_mul(2)?;
    let encoded = data.get(start..start.checked_add(length)?)?;
    String::from_utf8(hex::decode(encoded).ok()?).ok()
}

async fn contract_read(
    app: &App,
    to: &str,
    signature: &str,
    args: &str,
) -> Result<String, ApiError> {
    let selector = super::digest(signature.as_bytes());
    let result = rpc(
        app,
        "eth_call",
        json!([{"to": to, "data": format!("0x{}{args}", &selector[..8])}, "latest"]),
    )
    .await?;
    result
        .as_str()
        .and_then(|value| value.strip_prefix("0x"))
        .map(str::to_owned)
        .ok_or_else(pending)
}

pub(super) async fn is_active(app: &App, registry: &str) -> Result<bool, ApiError> {
    let args = format!("{}{:064x}", &app.config.pool.id[2..], app.config.pool.epoch);
    let result = contract_read(app, registry, "isActive(bytes32,uint256)", &args).await?;
    match result.as_str() {
        value if value == format!("{:064x}", 1) => Ok(true),
        value if value == format!("{:064x}", 0) => Ok(false),
        _ => Err(pending()),
    }
}

fn missing_pool() -> ApiError {
    ApiError(StatusCode::NOT_FOUND, "pool not found")
}

impl Market {
    async fn select(&self, id: &str, epoch: Option<u64>) -> Result<Arc<App>, ApiError> {
        let catalog = self.catalog.read().await;
        let epochs = catalog.pools.get(id).ok_or_else(missing_pool)?;
        let active = epochs
            .last_key_value()
            .map(|(_, app)| app)
            .ok_or_else(missing_pool)?;
        Ok(epoch
            .and_then(|epoch| epochs.get(&epoch))
            .unwrap_or(active)
            .clone())
    }
}

async fn pools(
    State(market): State<Arc<Market>>,
    Query(filter): Query<Filter>,
) -> Result<Json<Value>, ApiError> {
    let catalog = market.catalog.read().await;
    let apps: Vec<_> = catalog
        .pools
        .values()
        .filter_map(|epochs| epochs.last_key_value().map(|(_, app)| app))
        .filter(|app| {
            filter
                .model
                .as_ref()
                .is_none_or(|model| model == &app.config.pool.model)
        })
        .filter(|app| {
            filter
                .content_hash
                .as_ref()
                .is_none_or(|hash| hash.eq_ignore_ascii_case(&app.config.pool.content_hash))
        })
        .filter(|app| {
            filter.eip.is_none_or(|number| {
                catalog
                    .library
                    .get(&app.config.pool.id)
                    .is_some_and(|entry| entry.number == number)
            })
        })
        .cloned()
        .collect();
    let mut pools = Vec::with_capacity(apps.len());
    for app in apps {
        let ledger = app.ledger.lock().await;
        let mut details = pool_details(&app, &app.config.pool.id, &ledger)?;
        label(&mut details, &catalog, &app.config.pool.id);
        pools.push(details);
    }
    Ok(Json(json!({"pools": pools})))
}

async fn details(
    State(market): State<Arc<Market>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let app = market.select(&id, None).await?;
    let ledger = app.ledger.lock().await;
    let mut details = pool_details(&app, &id, &ledger)?;
    label(&mut details, &*market.catalog.read().await, &id);
    Ok(Json(details))
}

async fn document(
    State(market): State<Arc<Market>>,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let app = market.select(&id, None).await?;
    let mut details = super::document_details(&app.config.pool, &id)?;
    label(&mut details, &*market.catalog.read().await, &id);
    Ok(Json(details))
}

fn quoted_epoch(headers: &HeaderMap) -> Result<Option<u64>, ApiError> {
    if !headers.contains_key("payment-signature") {
        return Ok(None);
    }
    let payment = super::Authorization::parse(headers)?;
    Ok(payment.payload["accepted"]["extra"]["splitfill"]["epoch"].as_u64())
}

async fn read(
    State(market): State<Arc<Market>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    let id = headers
        .get("x-splitfill-pool")
        .map(|v| v.to_str())
        .transpose()
        .map_err(|_| bad_request("invalid pool header"))?
        .or_else(|| body["splitfill"]["pool_id"].as_str())
        .ok_or_else(missing_pool)?;
    let app = market.select(id, quoted_epoch(&headers)?).await?;
    chat(State(app), headers, Json(body)).await
}

/// `POST /v1/chat/completions`. A request with `splitfill.publish` names its document
/// instead of a pool: it publishes and reads in one payment, or reads an existing pool.
async fn chat_or_publish(
    State(market): State<Arc<Market>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    if body["splitfill"]["publish"].is_null() {
        return read(State(market), headers, Json(body)).await;
    }
    publish::publish_read(market, headers, body).await
}

async fn operation(
    State(market): State<Arc<Market>>,
    Path(path): Path<(String, u64, String)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let app = market.select(&path.0, Some(path.1)).await?;
    super::operations::status(State(app), Path(path), headers).await
}

async fn rebate(
    State(market): State<Arc<Market>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let app = market.select(&id, quoted_epoch(&headers)?).await?;
    get_rebate(State(app), Path(id), headers).await
}

async fn fees(
    State(market): State<Arc<Market>>,
    query: Query<super::FeeQuery>,
) -> Result<Json<super::fees::History>, ApiError> {
    let app = market
        .catalog
        .read()
        .await
        .pools
        .values()
        .next()
        .and_then(|epochs| epochs.last_key_value())
        .map(|(_, app)| app.clone())
        .ok_or_else(missing_pool)?;
    fee_history(State(app), query).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry() -> LibraryEntry {
        LibraryEntry {
            collection: "EIP".into(),
            number: 7702,
            title: "Set Code for EOAs".into(),
            section: "Specification".into(),
            slug: "specification".into(),
            source: "https://eips.ethereum.org/EIPS/eip-7702".into(),
            status: Some("Final".into()),
            version: Some("0123abcd".into()),
            position: 2,
        }
    }

    #[test]
    fn a_library_entry_is_checked_and_labelled_reviewed() {
        assert!(entry().valid());
        let public = entry().public();
        assert_eq!(public["id"], "EIP-7702");
        assert_eq!(public["reviewed"], true);
        for broken in [
            LibraryEntry {
                collection: "BIP".into(),
                ..entry()
            },
            LibraryEntry {
                number: 0,
                ..entry()
            },
            LibraryEntry {
                slug: "Spec ification".into(),
                ..entry()
            },
            LibraryEntry {
                source: "http://eips.ethereum.org/x".into(),
                ..entry()
            },
            LibraryEntry {
                title: " ".into(),
                ..entry()
            },
        ] {
            assert!(!broken.valid());
        }
    }
}
