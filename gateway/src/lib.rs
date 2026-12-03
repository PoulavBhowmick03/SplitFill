pub mod fees;
pub mod pricing;
pub mod residency;

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;
