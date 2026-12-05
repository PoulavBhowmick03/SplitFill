use std::{sync::Arc, time::Duration};

use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::json;

use super::{
    ApiError, App, Authorization, confirmed_facilitated, facilitator_request, pending, post_json,
    result,
};

pub(super) const PATH: &str = "/v1/pools/{id}/operations/{epoch}/{operation}";

pub(super) fn accepted(app: &App, payment: &Authorization) -> Result<Response, ApiError> {
    let pool = &app.config.pool;
    let location = format!(
        "/v1/pools/{}/operations/{}/{}",
        pool.id, pool.epoch, payment.proof
    );
    let header = HeaderValue::from_str(&location).map_err(|_| pending())?;
    let mut response = (
        StatusCode::ACCEPTED,
        Json(json!({
            "status": "confirming",
            "operation_id": payment.proof,
            "status_url": location,
        })),
    )
        .into_response();
    response.headers_mut().insert(header::LOCATION, header);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("4"));
    Ok(response)
}

pub(super) fn expired() -> ApiError {
    ApiError(
        StatusCode::CONFLICT,
        "authorization expired without a settled transfer",
    )
}

pub(super) async fn status(
    State(app): State<Arc<App>>,
    Path((id, epoch, operation)): Path<(String, u64, String)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let missing = || ApiError(StatusCode::NOT_FOUND, "operation not found");
    let payment = Authorization::parse(&headers).map_err(|_| missing())?;
    if app.config.pool.id != id || app.config.pool.epoch != epoch || payment.proof != operation {
        return Err(missing());
    }
    let ledger = app.ledger.lock().await;
    match ledger.async_status(&operation)? {
        Some(true) => Err(expired()),
        Some(false) => match ledger.receipt(&payment.key)? {
            Some(receipt) if receipt.proof == operation => result(receipt),
            _ => accepted(&app, &payment),
        },
        None => Err(missing()),
    }
}

pub(super) fn start(app: &Arc<App>) {
    let app = Arc::downgrade(app);
    tokio::spawn(async move {
        loop {
            {
                let Some(app) = app.upgrade() else {
                    return;
                };
                if !app.accepting.load(std::sync::atomic::Ordering::Acquire) {
                    return;
                }
                if let Err(error) = reconcile(&app).await
                    && error.0 == StatusCode::INTERNAL_SERVER_ERROR
                {
                    tracing::error!(pool_id = %app.config.pool.id, "async settlement journal failed");
                }
            }
            tokio::time::sleep(Duration::from_secs(4)).await;
        }
    });
}

async fn reconcile(app: &App) -> Result<(), ApiError> {
    let job = app.ledger.lock().await.queued()?;
    let Some((payload, index, amount)) = job else {
        return Ok(());
    };
    let payment = Authorization::from_payload(serde_json::from_str(&payload).map_err(|_| {
        ApiError(
            StatusCode::INTERNAL_SERVER_ERROR,
            "invalid queued authorization",
        )
    })?)?;
    let body = facilitator_request(&payment, &payment.payload["accepted"]);
    // The bridge records this authorization before contacting the external facilitator.
    // Repeating settle resumes that operation, or starts it if the previous call never arrived.
    let response = post_json(&app.client, &app.config.facilitator, "settle", &body)
        .await
        .map_err(|_| pending())?;
    if response["settlementStatus"] == "expired_unpaid" {
        app.ledger
            .lock()
            .await
            .expire_queued(&payment.proof, &payment.key)?;
        return Ok(());
    }
    let confirmed = confirmed_facilitated(app, &payment, index, &amount, &response).await?;
    app.ledger.lock().await.complete(&payment.key, &confirmed)?;
    Ok(())
}
