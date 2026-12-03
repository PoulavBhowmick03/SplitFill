use thiserror::Error;

#[derive(Debug, Error)]
pub enum PricingError {
    #[error("reader index must be between one and the epoch reader count")]
    InvalidIndex,
}

/// Price in atomic units with the remainder rounded toward the vault.
pub fn payment(cost: u128, index: u64) -> Result<u128, PricingError> {
    if index == 0 {
        return Err(PricingError::InvalidIndex);
    }
    Ok(cost.div_ceil(u128::from(index)))
}

/// Cumulative entitlement before deducting earlier withdrawals.
pub fn entitlement(cost: u128, index: u64, readers: u64) -> Result<u128, PricingError> {
    if index == 0 || index > readers {
        return Err(PricingError::InvalidIndex);
    }
    let (index, readers) = (u128::from(index), u128::from(readers));
    // Split the rational into whole divisions using C/i - C/N. The
    // fractional comparison needs only products of two values below 2^64.
    let whole = cost / index - cost / readers;
    let left = (cost % index) * readers;
    let right = (cost % readers) * index;
    Ok(whole - u128::from(left < right))
}
