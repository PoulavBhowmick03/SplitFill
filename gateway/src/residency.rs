//! Observational view of one pool's public prefix on one vLLM engine.

use std::{
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_bytes::ByteBuf;
use thiserror::Error;

pub const BLOCK_SIZE: usize = 16;
const MAX_FRAME_BYTES: i64 = 4 * 1024 * 1024;
const MAX_EVENT_AGE: Duration = Duration::from_secs(30);
const MONITOR: &str = "inproc://splitfill-kv-monitor";

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Residency {
    Unknown,
    Cold,
    Resident,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[cfg_attr(test, derive(Serialize))]
#[serde(untagged)]
enum Hash {
    Integer(u64),
    Bytes(ByteBuf),
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(Serialize))]
#[serde(tag = "type")]
enum Event {
    BlockStored {
        block_hashes: Vec<Hash>,
        parent_block_hash: Option<Hash>,
        token_ids: Vec<u32>,
        block_size: usize,
        medium: Option<String>,
        group_idx: Option<u32>,
        extra_keys: Option<Vec<Option<Vec<Option<String>>>>>,
    },
    BlockRemoved {
        block_hashes: Vec<Hash>,
        medium: Option<String>,
        group_idx: Option<u32>,
    },
    AllBlocksCleared,
}

#[derive(Debug, Error)]
enum FrameError {
    #[error("invalid topic, sequence or frame count")]
    Framing,
    #[error("invalid MessagePack batch: {0}")]
    Payload(#[from] rmp_serde::decode::Error),
    #[error("expected data parallel rank zero")]
    Rank,
    #[error("invalid cache block layout")]
    Blocks,
}

struct Prefix {
    tokens: Vec<u32>,
    salt: String,
    chain: Vec<Hash>,
    known: bool,
    sequence: Option<u64>,
    updated: Option<Instant>,
}

impl Prefix {
    fn invalidate(&mut self) {
        self.chain.clear();
        self.known = false;
        self.sequence = None;
        self.updated = None;
    }

    fn observe(&self, now: Instant) -> Residency {
        if !self.known
            || self
                .updated
                .is_none_or(|updated| now.saturating_duration_since(updated) > MAX_EVENT_AGE)
        {
            Residency::Unknown
        } else if self.chain.len() * BLOCK_SIZE == self.tokens.len() {
            Residency::Resident
        } else {
            Residency::Cold
        }
    }

    fn update(&mut self, frames: &[Vec<u8>], topic: &[u8]) -> Result<(), FrameError> {
        let [actual_topic, sequence, payload] = frames else {
            return Err(FrameError::Framing);
        };
        if actual_topic != topic {
            return Ok(()); // ZeroMQ subscriptions match topic prefixes.
        }
        let sequence = u64::from_be_bytes(
            sequence
                .as_slice()
                .try_into()
                .map_err(|_| FrameError::Framing)?,
        );
        let (_timestamp, events, rank): (f64, Vec<Event>, Option<u32>) =
            rmp_serde::from_slice(payload)?;
        if rank != Some(0) {
            return Err(FrameError::Rank);
        }
        match self.sequence {
            Some(prior) if prior.checked_add(1) != Some(sequence) => {
                tracing::warn!(prior, sequence, "KV event discontinuity");
                self.invalidate();
            }
            None if sequence == 0 => self.known = true,
            _ => {}
        }
        self.sequence = Some(sequence);
        for event in events {
            self.apply(event)?;
        }
        // A store chain built entirely after a gap proves this prefix again.
        if self.chain.len() * BLOCK_SIZE == self.tokens.len() {
            self.known = true;
        }
        self.updated = Some(Instant::now());
        Ok(())
    }

    fn apply(&mut self, event: Event) -> Result<(), FrameError> {
        match event {
            Event::AllBlocksCleared => {
                self.chain.clear();
                self.known = true;
            }
            Event::BlockRemoved {
                block_hashes,
                medium,
                group_idx,
            } if gpu_group(&medium, group_idx) => {
                if let Some(index) = self
                    .chain
                    .iter()
                    .position(|hash| block_hashes.contains(hash))
                {
                    self.chain.truncate(index);
                }
            }
            Event::BlockStored {
                block_hashes,
                parent_block_hash,
                token_ids,
                block_size,
                medium,
                group_idx,
                extra_keys,
            } if gpu_group(&medium, group_idx) => {
                if block_size != BLOCK_SIZE
                    || block_hashes.len().checked_mul(block_size) != Some(token_ids.len())
                    || extra_keys
                        .as_ref()
                        .is_some_and(|extra| extra.len() != block_hashes.len())
                {
                    return Err(FrameError::Blocks);
                }
                self.store(
                    &block_hashes,
                    &token_ids,
                    parent_block_hash.as_ref(),
                    extra_keys.as_deref(),
                );
            }
            _ => {}
        }
        Ok(())
    }

    fn store<'a>(
        &mut self,
        hashes: &'a [Hash],
        tokens: &[u32],
        mut parent: Option<&'a Hash>,
        extras: Option<&[Option<Vec<Option<String>>>]>,
    ) {
        for (offset, (hash, tokens)) in hashes
            .iter()
            .zip(tokens.as_chunks::<BLOCK_SIZE>().0)
            .enumerate()
        {
            let extra = extras.and_then(|entries| entries[offset].as_deref());
            let index = match parent {
                None if matches!(extra, Some([Some(salt)]) if salt == &self.salt) => Some(0),
                Some(parent) if extra.is_none() => self
                    .chain
                    .iter()
                    .position(|known| known == parent)
                    .map(|index| index + 1),
                _ => None,
            };
            if let Some(index) = index
                && self.tokens.as_chunks::<BLOCK_SIZE>().0.get(index) == Some(tokens)
            {
                match self.chain.get(index) {
                    Some(existing) if existing == hash => {}
                    Some(_) => {
                        // Conflicting identity for the same token path invalidates the prior branch.
                        self.chain.truncate(index);
                        self.chain.push(hash.clone());
                    }
                    None => self.chain.push(hash.clone()),
                }
            }
            parent = Some(hash);
        }
    }
}

fn gpu_group(medium: &Option<String>, group: Option<u32>) -> bool {
    medium.as_deref() == Some("GPU") && matches!(group, None | Some(0))
}

pub struct Observer(Arc<Mutex<Prefix>>, Arc<AtomicBool>);

impl Observer {
    pub fn connect(
        endpoint: &str,
        topic: String,
        salt: String,
        tokens: Vec<u32>,
    ) -> Result<Self, crate::BoxError> {
        if tokens.is_empty() || !tokens.len().is_multiple_of(BLOCK_SIZE) {
            return Err("public prefix must contain complete cache blocks".into());
        }
        let context = zmq::Context::new();
        let subscriber = context.socket(zmq::SUB)?;
        subscriber.set_maxmsgsize(MAX_FRAME_BYTES)?;
        subscriber.set_rcvhwm(256)?;
        subscriber.set_linger(0)?;
        subscriber.set_subscribe(topic.as_bytes())?;
        let monitor_mask = zmq::SocketEvent::DISCONNECTED as i32 | zmq::SocketEvent::CLOSED as i32;
        subscriber.monitor(MONITOR, monitor_mask)?;
        let monitor = context.socket(zmq::PAIR)?;
        monitor.set_linger(0)?;
        monitor.connect(MONITOR)?;
        subscriber.connect(endpoint)?;
        let state = Arc::new(Mutex::new(Prefix {
            salt,
            tokens,
            chain: Vec::new(),
            known: false,
            sequence: None,
            updated: None,
        }));
        let weak = Arc::downgrade(&state);
        let active = Arc::new(AtomicBool::new(true));
        let active_worker = active.clone();
        thread::Builder::new()
            .name("vllm-kv-events".into())
            .spawn(move || {
                if let Err(error) = watch(
                    &subscriber,
                    &monitor,
                    topic.as_bytes(),
                    &weak,
                    &active_worker,
                ) {
                    if let Some(state) = weak.upgrade()
                        && let Ok(mut state) = state.lock()
                    {
                        state.invalidate();
                    }
                    tracing::warn!(%error, "KV event observer stopped");
                }
            })?;
        Ok(Self(state, active))
    }

    pub(crate) fn stop(&self) {
        self.1.store(false, Ordering::Release);
    }

    /// The number of consecutive public blocks proven by a fresh event view.
    pub fn resident_blocks(&self) -> usize {
        self.0.lock().map_or(0, |prefix| {
            if prefix.observe(Instant::now()) == Residency::Unknown {
                0
            } else {
                prefix.chain.len()
            }
        })
    }

    /// Snapshot before dispatch. This observation does not reserve cache blocks.
    pub fn residency(&self) -> Residency {
        self.0
            .lock()
            .map_or(Residency::Unknown, |prefix| prefix.observe(Instant::now()))
    }
}

fn watch(
    subscriber: &zmq::Socket,
    monitor: &zmq::Socket,
    topic: &[u8],
    weak: &Weak<Mutex<Prefix>>,
    active: &AtomicBool,
) -> Result<(), zmq::Error> {
    while active.load(Ordering::Acquire) && weak.strong_count() != 0 {
        let mut sockets = [
            monitor.as_poll_item(zmq::POLLIN),
            subscriber.as_poll_item(zmq::POLLIN),
        ];
        match zmq::poll(&mut sockets, 250) {
            Err(zmq::Error::EINTR) => continue,
            result => {
                result?;
            }
        }
        let Some(state) = weak.upgrade() else {
            break;
        };
        if sockets[0].is_readable() {
            monitor.recv_multipart(zmq::DONTWAIT)?;
            // Discard batches queued across the old connection boundary.
            while subscriber.recv_multipart(zmq::DONTWAIT).is_ok() {}
            if let Ok(mut state) = state.lock() {
                state.invalidate();
            }
            continue;
        }
        if sockets[1].is_readable() {
            let message = subscriber.recv_multipart(zmq::DONTWAIT)?;
            if let Ok(mut state) = state.lock()
                && let Err(error) = state.update(&message, topic)
            {
                tracing::warn!(%error, "KV event view invalidated");
                state.invalidate();
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOPIC: &[u8] = b"kv";

    fn prefix() -> Prefix {
        Prefix {
            tokens: (0..32).collect(),
            salt: "pool-a".into(),
            chain: Vec::new(),
            known: false,
            sequence: None,
            updated: None,
        }
    }

    fn frame(sequence: u64, events: Vec<Event>) -> Vec<Vec<u8>> {
        vec![
            TOPIC.to_vec(),
            sequence.to_be_bytes().to_vec(),
            rmp_serde::to_vec_named(&(0.0, events, 0_u32)).unwrap(),
        ]
    }

    fn store(
        hashes: Vec<Hash>,
        parent: Option<Hash>,
        tokens: impl Iterator<Item = u32>,
        salt: Option<&str>,
    ) -> Event {
        let mut extras = vec![None; hashes.len()];
        if let Some(salt) = salt {
            extras[0] = Some(vec![Some(salt.into())]);
        }
        Event::BlockStored {
            block_hashes: hashes,
            parent_block_hash: parent,
            token_ids: tokens.collect(),
            block_size: BLOCK_SIZE,
            medium: Some("GPU".into()),
            group_idx: Some(0),
            extra_keys: Some(extras),
        }
    }

    fn full(salt: &str) -> Event {
        store(
            vec![Hash::Integer(u64::MAX), Hash::Integer(2)],
            None,
            0..32,
            Some(salt),
        )
    }

    #[test]
    fn matching_stores_build_prefix_and_eviction_invalidates_it() {
        let mut state = prefix();
        assert_eq!(state.observe(Instant::now()), Residency::Unknown);
        state
            .update(&frame(0, vec![full("other-pool")]), TOPIC)
            .unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Cold);
        state
            .update(&frame(1, vec![full("pool-a")]), TOPIC)
            .unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Resident);
        let removed = Event::BlockRemoved {
            block_hashes: vec![Hash::Integer(2)],
            medium: Some("GPU".into()),
            group_idx: None,
        };
        state.update(&frame(2, vec![removed]), TOPIC).unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Cold);
        state
            .update(&frame(3, vec![full("pool-a")]), TOPIC)
            .unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Resident);
    }

    #[test]
    fn continuity_loss_and_staleness_require_new_evidence() {
        let mut state = prefix();
        state
            .update(&frame(22, vec![full("pool-a")]), TOPIC)
            .unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Resident);
        assert_eq!(
            state.observe(Instant::now() + MAX_EVENT_AGE + Duration::from_secs(1)),
            Residency::Unknown
        );
        state
            .update(&frame(24, vec![full("other-pool")]), TOPIC)
            .unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Unknown);
        state
            .update(&frame(25, vec![Event::AllBlocksCleared]), TOPIC)
            .unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Cold);
        state.invalidate();
        assert_eq!(state.observe(Instant::now()), Residency::Unknown);
    }

    #[test]
    fn split_batch_stores_extend_only_the_matching_token_chain() {
        let mut state = prefix();
        let root = Hash::Bytes(ByteBuf::from(vec![1; 32]));
        let stored = store(vec![root.clone()], None, 0..16, Some("pool-a"));
        state.update(&frame(0, vec![stored]), TOPIC).unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Cold);
        let mismatch = store(
            vec![Hash::Integer(2)],
            Some(root.clone()),
            (16..32).rev(),
            None,
        );
        state.update(&frame(1, vec![mismatch]), TOPIC).unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Cold);
        let stored = store(vec![Hash::Integer(2)], Some(root), 16..32, None);
        state.update(&frame(2, vec![stored]), TOPIC).unwrap();
        assert_eq!(state.observe(Instant::now()), Residency::Resident);
    }

    #[test]
    fn socket_disconnect_invalidates_cached_observation() {
        let context = zmq::Context::new();
        let publisher = context.socket(zmq::XPUB).unwrap();
        publisher.set_linger(0).unwrap();
        publisher.set_rcvtimeo(3000).unwrap();
        publisher.bind("tcp://127.0.0.1:*").unwrap();
        let endpoint = publisher.get_last_endpoint().unwrap().unwrap();
        let observer =
            Observer::connect(&endpoint, "kv".into(), "pool-a".into(), (0..32).collect()).unwrap();
        assert_eq!(publisher.recv_bytes(0).unwrap(), [1, b'k', b'v']);
        publisher
            .send_multipart(frame(0, vec![full("pool-a")]), 0)
            .unwrap();

        fn await_residency(observer: &Observer, expected: Residency) {
            let deadline = Instant::now() + Duration::from_secs(3);
            while observer.residency() != expected && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(5));
            }
            assert_eq!(observer.residency(), expected);
        }

        await_residency(&observer, Residency::Resident);
        drop(publisher);
        await_residency(&observer, Residency::Unknown);
    }
}
