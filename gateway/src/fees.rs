//! Sampling and history for the KV cache rent base fee.

use std::{
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use reqwest::{Client, Url};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;

const PPM: u32 = 1_000_000;
const TARGET: u32 = 700_000;
const MAX_CHANGE_DIVISOR: u128 = 8;
pub const MAX_HISTORY: usize = 1024;

pub fn next_base_fee(base: u128, utilization: u32) -> u128 {
    let distance = u128::from(utilization.abs_diff(TARGET).min(TARGET));
    let denominator = u128::from(TARGET) * MAX_CHANGE_DIVISOR;
    // Split the multiplication so it is exact at the full width of a fee.
    let change = (base / denominator) * distance + (base % denominator) * distance / denominator;
    if utilization >= TARGET {
        base.saturating_add(change)
    } else {
        base.saturating_sub(change).max(1)
    }
}

fn cache_utilization(metrics: &str) -> Option<u32> {
    const METRIC: &str = "vllm:kv_cache_usage_perc";
    let mut samples = metrics.lines().filter_map(|line| {
        let sample = line.strip_prefix(METRIC)?;
        let sample = if sample.starts_with('{') {
            sample.rsplit_once('}')?.1
        } else if sample.starts_with(char::is_whitespace) {
            sample
        } else {
            return None; // Another metric shares the same prefix.
        };
        let ratio: f64 = sample.split_whitespace().next()?.parse().ok()?;
        (0.0..=1.0)
            .contains(&ratio)
            .then(|| (ratio * f64::from(PPM)).round() as u32)
    });
    let sample = samples.next()?;
    samples.next().is_none().then_some(sample)
}

#[derive(Debug, Serialize)]
pub struct History {
    pub base_fee: Vec<String>,
    pub utilization: Vec<f64>,
}

pub struct FeeHistory {
    connection: Connection,
    initial: u128,
}

impl FeeHistory {
    pub fn open(
        path: &Path,
        initial: u128,
        rent: Option<u128>,
        pool_id: &str,
    ) -> rusqlite::Result<Self> {
        let connection = Connection::open(path)?;
        connection.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             CREATE TABLE IF NOT EXISTS fee_checkpoints (
                 id INTEGER PRIMARY KEY,
                 sampled_at INTEGER NOT NULL,
                 utilization_ppm INTEGER NOT NULL,
                 base_fee TEXT NOT NULL,
                 next_base_fee TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS rent_account (
                 id INTEGER PRIMARY KEY CHECK (id=1),
                 initial TEXT NOT NULL,
                 remaining TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS rent_pool (
                 id INTEGER PRIMARY KEY CHECK (id=1),
                 pool_id TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS rent_debits (
                 fee_checkpoint INTEGER PRIMARY KEY,
                 sampled_at INTEGER NOT NULL,
                 blocks INTEGER NOT NULL,
                 charged TEXT NOT NULL,
                 remaining TEXT NOT NULL
             );",
        )?;
        if let Some(credits) = rent {
            connection.execute(
                "INSERT OR IGNORE INTO rent_account VALUES (1, ?1, ?1)",
                [credits.to_string()],
            )?;
        }
        connection.execute(
            "INSERT OR IGNORE INTO rent_pool SELECT id, ?1 FROM rent_account WHERE id=1",
            [pool_id],
        )?;
        let stored_pool = connection
            .query_row("SELECT pool_id FROM rent_pool WHERE id=1", [], |row| {
                row.get::<_, String>(0)
            })
            .optional()?;
        if stored_pool
            .as_deref()
            .is_some_and(|stored| stored != pool_id)
        {
            return Err(rusqlite::Error::InvalidQuery);
        }
        Ok(Self {
            connection,
            initial,
        })
    }

    fn record(
        &mut self,
        utilization: u32,
        timestamp: i64,
        interval: i64,
        resident_blocks: usize,
    ) -> rusqlite::Result<()> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous = transaction
            .query_row(
                "SELECT sampled_at, next_base_fee FROM fee_checkpoints ORDER BY id DESC LIMIT 1",
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        let current = if let Some((sampled_at, next)) = previous {
            if timestamp.saturating_sub(sampled_at) < interval {
                return Ok(());
            }
            parse_fee(&next, 1)?
        } else {
            self.initial
        };
        let next = next_base_fee(current, utilization);
        transaction.execute(
            "INSERT INTO fee_checkpoints(sampled_at,utilization_ppm,base_fee,next_base_fee) VALUES (?1,?2,?3,?4)",
            params![timestamp, utilization, current.to_string(), next.to_string()],
        )?;
        let checkpoint = transaction.last_insert_rowid();
        let balance = transaction
            .query_row("SELECT remaining FROM rent_account WHERE id=1", [], |row| {
                row.get::<_, String>(0)
            })
            .optional()?;
        if let Some(balance) = balance
            && resident_blocks > 0
        {
            let balance = parse_fee(&balance, 0)?;
            let charged = balance.min(current.saturating_mul(resident_blocks as u128));
            if charged > 0 {
                let remaining = (balance - charged).to_string();
                transaction.execute(
                    "UPDATE rent_account SET remaining=? WHERE id=1",
                    [&remaining],
                )?;
                transaction.execute(
                    "INSERT INTO rent_debits VALUES (?1,?2,?3,?4,?5)",
                    params![
                        checkpoint,
                        timestamp,
                        resident_blocks,
                        charged.to_string(),
                        remaining
                    ],
                )?;
            }
        }
        transaction.commit()
    }

    pub fn exhausted(&self) -> rusqlite::Result<bool> {
        self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM rent_account WHERE remaining='0')",
            [],
            |row| row.get(0),
        )
    }

    pub fn visible_rent_balance(&self, delay: i64) -> rusqlite::Result<Option<String>> {
        self.connection
            .query_row(
                "SELECT COALESCE(
                (SELECT remaining FROM rent_debits WHERE sampled_at <= unixepoch() - ?1
                    ORDER BY fee_checkpoint DESC LIMIT 1),
                initial
             ) FROM rent_account WHERE id=1",
                [delay],
                |row| row.get(0),
            )
            .optional()
    }

    pub fn history(&self, blocks: usize) -> rusqlite::Result<History> {
        let mut statement = self.connection.prepare(
            "SELECT utilization_ppm, base_fee, next_base_fee
             FROM fee_checkpoints ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = statement.query_map([blocks], |row| {
            Ok((
                row.get::<_, u32>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        let rows = rows.collect::<Result<Vec<_>, _>>()?;
        let mut base_fee: Vec<_> = rows.iter().rev().map(|row| row.1.clone()).collect();
        base_fee.push(
            rows.first()
                .map_or_else(|| self.initial.to_string(), |row| row.2.clone()),
        );
        let utilization = rows
            .iter()
            .rev()
            .map(|row| f64::from(row.0) / f64::from(PPM))
            .collect();
        Ok(History {
            base_fee,
            utilization,
        })
    }
}

fn parse_fee(value: &str, column: usize) -> rusqlite::Result<u128> {
    value.parse().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

pub fn start_sampling(
    history: &Arc<Mutex<FeeHistory>>,
    client: Client,
    metrics_url: Url,
    interval: u32,
    observer: Option<Arc<crate::residency::Observer>>,
    active: Arc<AtomicBool>,
) {
    let history = Arc::downgrade(history);
    tokio::spawn(async move {
        while active.load(Ordering::Acquire) {
            let Some(history) = history.upgrade() else {
                break;
            };
            let fetched = async {
                client
                    .get(metrics_url.clone())
                    .timeout(Duration::from_secs(3))
                    .send()
                    .await?
                    .error_for_status()?
                    .text()
                    .await
            }
            .await;
            if let Ok(body) = fetched
                && let Some(utilization) = cache_utilization(&body)
                && let Ok(mut history) = history.lock()
            {
                let clock = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
                if let Ok(clock) = clock
                    && let Ok(timestamp) = i64::try_from(clock.as_secs())
                    && let Err(error) = history.record(
                        utilization,
                        timestamp,
                        i64::from(interval),
                        observer
                            .as_ref()
                            .map_or(0, |observer| observer.resident_blocks()),
                    )
                {
                    tracing::warn!(%error, "fee history checkpoint failed");
                }
            }
            drop(history);
            tokio::time::sleep(Duration::from_secs(u64::from(interval))).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fees_move_toward_target_and_respect_step_cap() {
        assert_eq!(next_base_fee(1_000, 0), 875);
        assert_eq!(next_base_fee(1_000, 670_000), 995);
        assert_eq!(next_base_fee(1_000, TARGET), 1_000);
        assert_eq!(next_base_fee(1_000, PPM), 1_053);
        assert_eq!(next_base_fee(1, 0), 1);
        assert_eq!(next_base_fee(u128::MAX, PPM), u128::MAX);
        assert_eq!(next_base_fee(u128::MAX, 0), u128::MAX - u128::MAX / 8);
    }

    #[test]
    fn parses_only_a_single_valid_vllm_sample() {
        assert_eq!(
            cache_utilization("vllm:kv_cache_usage_perc 0.7\n"),
            Some(TARGET)
        );
        assert_eq!(
            cache_utilization("vllm:kv_cache_usage_perc{engine=\"0\"} 1.5e-1\n"),
            Some(150_000)
        );
        assert_eq!(cache_utilization("vllm:kv_cache_usage_perc 2\n"), None);
        assert_eq!(
            cache_utilization("vllm:kv_cache_usage_perc_total 0.7\n"),
            None
        );
        assert_eq!(
            cache_utilization("vllm:kv_cache_usage_perc 0\nvllm:kv_cache_usage_perc 1\n"),
            None
        );
    }

    #[test]
    fn chronological_history_includes_next_fee_and_retains_checkpoints() {
        let mut history = FeeHistory::open(Path::new(":memory:"), 1000, None, "pool").unwrap();
        assert_eq!(history.history(3).unwrap().base_fee, ["1000"]);
        history.record(0, 10, 2, 0).unwrap();
        history.record(0, 11, 2, 0).unwrap();
        history.record(TARGET, 12, 2, 0).unwrap();
        let all = history.history(3).unwrap();
        assert_eq!(all.base_fee, ["1000", "875", "875"]);
        assert_eq!(all.utilization, [0.0, 0.7]);
        assert_eq!(history.history(1).unwrap().base_fee, ["875", "875"]);
    }

    #[test]
    fn charges_only_observed_blocks_and_saturates_at_zero() {
        let mut history = FeeHistory::open(Path::new(":memory:"), 50, Some(225), "pool").unwrap();
        history.record(TARGET, 10, 1, 2).unwrap();
        assert_eq!(
            history.visible_rent_balance(0).unwrap().as_deref(),
            Some("125")
        );
        history.record(TARGET, 11, 1, 0).unwrap();
        assert_eq!(
            history.visible_rent_balance(0).unwrap().as_deref(),
            Some("125")
        );
        history.record(TARGET, 12, 1, 3).unwrap();
        history.record(TARGET, 13, 1, 3).unwrap();
        assert!(history.exhausted().unwrap());
        assert_eq!(
            history.visible_rent_balance(0).unwrap().as_deref(),
            Some("0")
        );
        let count: usize = history
            .connection
            .query_row("SELECT COUNT(*) FROM rent_debits", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);
    }
}
