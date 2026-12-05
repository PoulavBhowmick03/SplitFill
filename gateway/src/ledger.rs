use std::path::Path;

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

use crate::{Authorization, BoxError, Config, digest};

pub struct Ledger(Connection);

pub struct Receipt {
    pub proof: String,
    pub request_hash: String,
    pub index: u64,
    pub amount: u128,
    pub output: Value,
    pub settlement: Value,
}

impl Ledger {
    pub fn open(path: &Path, config: &Config) -> Result<Self, BoxError> {
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;
             CREATE TABLE IF NOT EXISTS configuration (
                 singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                 fingerprint TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS reads (
                 payment_key TEXT PRIMARY KEY,
                 payer TEXT NOT NULL UNIQUE,
                 proof TEXT NOT NULL,
                 request_hash TEXT NOT NULL,
                 reader_index INTEGER NOT NULL UNIQUE,
                 amount TEXT NOT NULL,
                 output TEXT NOT NULL,
                 settlement TEXT,
                 recorded_at INTEGER
             );
             CREATE TABLE IF NOT EXISTS async_reads (
                 proof TEXT PRIMARY KEY,
                 payment_key TEXT NOT NULL,
                 payload TEXT,
                 expired INTEGER NOT NULL DEFAULT 0,
                 accepted_at INTEGER NOT NULL DEFAULT (unixepoch())
             );
             CREATE TRIGGER IF NOT EXISTS scrub_async_authorization
             AFTER UPDATE OF settlement ON reads WHEN NEW.settlement IS NOT NULL
             BEGIN UPDATE async_reads SET payload = NULL WHERE proof = NEW.proof; END;
             CREATE UNIQUE INDEX IF NOT EXISTS one_pending_read
                 ON reads ((1)) WHERE settlement IS NULL;",
        )?;
        let mut configuration = vec![
            serde_json::json!(config.pool.id),
            serde_json::json!(config.pool.salt),
            serde_json::json!(config.pool.cost),
            serde_json::json!(config.network),
            serde_json::json!(config.asset),
            serde_json::json!(config.pay_to),
            serde_json::json!(config.vault),
        ];
        if config.facilitated {
            configuration.push(serde_json::json!("facilitated"));
        }
        let fingerprint = digest(&serde_json::to_vec(&configuration)?);
        db.execute(
            "INSERT OR IGNORE INTO configuration VALUES (1, ?1)",
            [&fingerprint],
        )?;
        let previous: String =
            db.query_row("SELECT fingerprint FROM configuration", [], |row| {
                row.get(0)
            })?;
        if previous != fingerprint {
            return Err("ledger configuration differs from the existing database".into());
        }
        Ok(Self(db))
    }

    pub fn readers(&self) -> rusqlite::Result<u64> {
        self.0.query_row(
            "SELECT COUNT(*) FROM reads WHERE settlement IS NOT NULL",
            [],
            |row| row.get(0),
        )
    }

    pub fn visible_readers(&self, delay: i64) -> rusqlite::Result<u64> {
        self.0.query_row(
            "SELECT COUNT(*) FROM reads WHERE recorded_at <= unixepoch() - ?1",
            [delay],
            |row| row.get(0),
        )
    }

    pub fn has_pending(&self) -> rusqlite::Result<bool> {
        self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM reads WHERE settlement IS NULL)",
            [],
            |row| row.get(0),
        )
    }

    pub fn pending(&self, key: &str) -> rusqlite::Result<Option<(String, String, u64, String)>> {
        self.0
            .query_row(
                "SELECT proof, request_hash, reader_index, amount FROM reads
                 WHERE payment_key = ?1 AND settlement IS NULL",
                [key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
    }

    pub fn has_reader(&self, payer: &str) -> rusqlite::Result<bool> {
        self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM reads WHERE payer = ?1)",
            [payer],
            |row| row.get(0),
        )
    }

    pub fn receipt(&self, key: &str) -> rusqlite::Result<Option<Receipt>> {
        self.0
            .query_row(
                "SELECT proof, request_hash, reader_index, amount, output, settlement
                 FROM reads WHERE payment_key = ?1 AND settlement IS NOT NULL",
                [key],
                |row| {
                    let amount: String = row.get(3)?;
                    let output: String = row.get(4)?;
                    let settlement: String = row.get(5)?;
                    Ok(Receipt {
                        proof: row.get(0)?,
                        request_hash: row.get(1)?,
                        index: row.get(2)?,
                        amount: amount.parse().map_err(|error| decode_error(3, error))?,
                        output: serde_json::from_str(&output)
                            .map_err(|error| decode_error(4, error))?,
                        settlement: serde_json::from_str(&settlement)
                            .map_err(|error| decode_error(5, error))?,
                    })
                },
            )
            .optional()
    }

    pub fn reserve(
        &self,
        authorization: &Authorization,
        request_hash: &str,
        index: u64,
        amount: u128,
        output: &Value,
    ) -> rusqlite::Result<bool> {
        let inserted = self.0.execute(
            "INSERT INTO reads
             (payment_key, payer, proof, request_hash, reader_index, amount, output)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
             WHERE ?5 = (SELECT COUNT(*) + 1 FROM reads WHERE settlement IS NOT NULL)
                   AND NOT EXISTS(SELECT 1 FROM reads WHERE settlement IS NULL OR payer = ?2)
                   AND NOT EXISTS(SELECT 1 FROM rent_account WHERE remaining = '0')",
            params![
                authorization.key,
                authorization.payer,
                authorization.proof,
                request_hash,
                index,
                amount.to_string(),
                output.to_string(),
            ],
        )?;
        Ok(inserted == 1)
    }

    /// Reader 1 of a pool published and read in one payment. The vault already recorded
    /// the read, so the row is settled at once. The output is filled in after inference.
    pub fn record_founder(
        &self,
        authorization: &Authorization,
        request_hash: &str,
        amount: u128,
        settlement: &Value,
    ) -> rusqlite::Result<bool> {
        let inserted = self.0.execute(
            "INSERT INTO reads
             (payment_key, payer, proof, request_hash, reader_index, amount, output,
              settlement, recorded_at)
             SELECT ?1, ?2, ?3, ?4, 1, ?5, 'null', ?6, unixepoch()
             WHERE NOT EXISTS(SELECT 1 FROM reads)",
            params![
                authorization.key,
                authorization.payer,
                authorization.proof,
                request_hash,
                amount.to_string(),
                settlement.to_string(),
            ],
        )?;
        Ok(inserted == 1)
    }

    /// Store the founder's answer once. A settled read keeps its first answer.
    pub fn fill_output(&self, key: &str, output: &Value) -> rusqlite::Result<()> {
        self.0.execute(
            "UPDATE reads SET output = ?2 WHERE payment_key = ?1 AND output = 'null'",
            params![key, output.to_string()],
        )?;
        Ok(())
    }

    pub fn queue(
        &mut self,
        authorization: &Authorization,
        request_hash: &str,
        index: u64,
        amount: u128,
        output: &Value,
    ) -> rusqlite::Result<bool> {
        let tx = self.0.unchecked_transaction()?;
        if !self.reserve(authorization, request_hash, index, amount, output)? {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO async_reads (proof, payment_key, payload) VALUES (?1, ?2, ?3)",
            params![
                authorization.proof,
                authorization.key,
                authorization.payload.to_string()
            ],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn async_status(&self, proof: &str) -> rusqlite::Result<Option<bool>> {
        self.0
            .query_row(
                "SELECT expired FROM async_reads WHERE proof = ?1",
                [proof],
                |row| row.get(0),
            )
            .optional()
    }

    pub fn pending_stats(&self) -> rusqlite::Result<(u64, u64)> {
        self.0.query_row(
            "SELECT COUNT(*), MAX(0, COALESCE(unixepoch() - MIN(accepted_at), 0))
             FROM async_reads WHERE payload IS NOT NULL",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
    }

    pub fn queued(&self) -> rusqlite::Result<Option<(String, u64, String)>> {
        self.0.query_row(
            "SELECT async_reads.payload, reads.reader_index, reads.amount FROM async_reads
             JOIN reads USING (payment_key) WHERE async_reads.payload IS NOT NULL AND reads.settlement IS NULL",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional()
    }

    pub fn expire_queued(&mut self, proof: &str, key: &str) -> rusqlite::Result<()> {
        let tx = self.0.transaction()?;
        tx.execute(
            "UPDATE async_reads SET payload=NULL, expired=1 WHERE proof=?1",
            [proof],
        )?;
        tx.execute(
            "DELETE FROM reads WHERE payment_key=?1 AND settlement IS NULL",
            [key],
        )?;
        tx.commit()
    }

    pub fn expire(&self, key: &str) -> rusqlite::Result<()> {
        self.0.execute(
            "DELETE FROM reads WHERE payment_key = ?1 AND settlement IS NULL",
            [key],
        )?;
        Ok(())
    }

    pub fn complete(&self, key: &str, settlement: &Value) -> rusqlite::Result<Receipt> {
        self.0.execute(
            "UPDATE reads SET settlement = ?2, recorded_at = unixepoch()
             WHERE payment_key = ?1 AND settlement IS NULL",
            params![key, settlement.to_string()],
        )?;
        self.receipt(key)?
            .ok_or(rusqlite::Error::QueryReturnedNoRows)
    }
}

fn decode_error(
    index: usize,
    error: impl std::error::Error + Send + Sync + 'static,
) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, Box::new(error))
}
