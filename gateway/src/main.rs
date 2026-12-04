use std::{env, error::Error, net::SocketAddr};

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
    tracing_subscriber::fmt().init();
    let app = splitfill_gateway::router(splitfill_gateway::Config::load()?).await?;
    let address: SocketAddr = env::var("SPLITFILL_BIND")
        .unwrap_or_else(|_| "127.0.0.1:8080".into())
        .parse()?;
    if !address.ip().is_loopback() {
        return Err("the local gateway must bind to a loopback IP".into());
    }
    let listener = tokio::net::TcpListener::bind(address).await?;
    tracing::info!(%address, "SplitFill gateway listening");
    axum::serve(listener, app).await?;
    Ok(())
}
