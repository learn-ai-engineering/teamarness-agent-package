//! Scoped retained blobs 1.0–1.1. Reads/status are passive; `prefer_fetch`
//! explicitly prioritizes an existing owner, never creates it or promises availability.
use super::{empty, field, grant_for, invalid_request, invalid_response, is_lower_hex};
use crate::capability::CapabilitySubscription;
use crate::{BackendError, CapabilityClient, Initialization, object};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use teamarness_package_protocol::JsonValue;
pub const IDENTITY: &str = "teamarness.synchronization.blobs";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BlobDescriptor {
    pub blob_id: String,
    pub sha256: String,
    pub size: u64,
}
impl BlobDescriptor {
    pub(crate) fn valid(&self) -> bool {
        is_lower_hex(&self.blob_id, 64)
            && is_lower_hex(&self.sha256, 64)
            && self.size <= 16 * 1024 * 1024
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlobState {
    Absent,
    WaitingForKey,
    Queued,
    Fetching,
    Present,
    Unavailable,
    Failed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlobReason {
    None,
    KeyMissing,
    NoPeer,
    Storage,
    Integrity,
    Capacity,
    Cancelled,
}
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlobStatus {
    pub blob: BlobDescriptor,
    pub state: BlobState,
    pub reason: BlobReason,
}
fn valid_owner(owner: &str) -> bool {
    !owner.is_empty() && owner.len() <= 128 && !owner.contains('\0')
}
fn descriptor_value(blob: &BlobDescriptor) -> Result<JsonValue, BackendError> {
    if !blob.valid() {
        return Err(invalid_request());
    }
    serde_json::to_value(blob).map_err(|_| invalid_request())
}
fn descriptors(blobs: &[BlobDescriptor], max: usize) -> Result<JsonValue, BackendError> {
    if blobs.len() > max {
        return Err(invalid_request());
    }
    let mut known = std::collections::BTreeMap::new();
    for blob in blobs {
        if known
            .insert(&blob.blob_id, blob)
            .is_some_and(|old| old != blob)
        {
            return Err(invalid_request());
        }
    }
    Ok(JsonValue::Array(
        blobs
            .iter()
            .map(descriptor_value)
            .collect::<Result<_, _>>()?,
    ))
}
fn decode_descriptor(value: JsonValue) -> Result<BlobDescriptor, BackendError> {
    let blob: BlobDescriptor = serde_json::from_value(value).map_err(|_| invalid_response())?;
    if !blob.valid() {
        return Err(invalid_response());
    }
    Ok(blob)
}
fn ack(value: JsonValue) -> Result<(), BackendError> {
    if value.as_object().is_some_and(|v| v.is_empty()) {
        Ok(())
    } else {
        Err(invalid_response())
    }
}

#[derive(Clone)]
pub struct Blobs {
    client: CapabilityClient,
    grant: String,
    minor: u16,
}
impl Blobs {
    pub fn from_initialization(
        init: &Initialization,
        client: CapabilityClient,
    ) -> Result<Self, BackendError> {
        Ok(Self {
            grant: grant_for(init, IDENTITY)?,
            minor: init.capability(IDENTITY).expect("grant").minor,
            client,
        })
    }
    pub async fn put(
        &self,
        owner: &str,
        path: &str,
        sha256: &str,
        size: u64,
    ) -> Result<BlobDescriptor, BackendError> {
        if !valid_owner(owner)
            || path.is_empty()
            || path.len() > 256
            || !is_lower_hex(sha256, 64)
            || size > 16 * 1024 * 1024
        {
            return Err(invalid_request());
        }
        let blob = decode_descriptor(
            self.client
                .call(
                    &self.grant,
                    "put",
                    object([
                        ("owner", owner.into()),
                        ("path", path.into()),
                        ("sha256", sha256.into()),
                        ("size", size.into()),
                    ]),
                )
                .await?,
        )?;
        if blob.sha256 != sha256 || blob.size != size {
            return Err(invalid_response());
        }
        Ok(blob)
    }
    pub async fn retain(
        &self,
        owner: &str,
        blobs: &[BlobDescriptor],
        fetch: bool,
    ) -> Result<(), BackendError> {
        if !valid_owner(owner) {
            return Err(invalid_request());
        }
        ack(self
            .client
            .call(
                &self.grant,
                "retain",
                object([
                    ("owner", owner.into()),
                    ("blobs", descriptors(blobs, 1000)?),
                    ("fetch", fetch.into()),
                ]),
            )
            .await?)
    }
    pub async fn release(&self, owner: &str) -> Result<(), BackendError> {
        if !valid_owner(owner) {
            return Err(invalid_request());
        }
        ack(self
            .client
            .call(&self.grant, "release", object([("owner", owner.into())]))
            .await?)
    }
    /// Requires minor 1; callers reconcile retention policy first. No fallback.
    pub async fn prefer_fetch(&self, owner: &str) -> Result<(), BackendError> {
        if self.minor < 1 {
            return Err(BackendError::new(
                "package.capability_version_unsupported",
                false,
                empty(),
            ));
        }
        if !valid_owner(owner) {
            return Err(invalid_request());
        }
        ack(self
            .client
            .call(
                &self.grant,
                "prefer_fetch",
                object([("owner", owner.into())]),
            )
            .await?)
    }
    pub async fn status(&self, blobs: &[BlobDescriptor]) -> Result<Vec<BlobStatus>, BackendError> {
        let value = self
            .client
            .call(
                &self.grant,
                "status",
                object([("blobs", descriptors(blobs, 256)?)]),
            )
            .await?;
        if value.as_object().is_none_or(|v| v.len() != 1) {
            return Err(invalid_response());
        }
        let result: Vec<BlobStatus> = serde_json::from_value(field(&value, "blobs")?.clone())
            .map_err(|_| invalid_response())?;
        if result.len() != blobs.len()
            || result
                .iter()
                .zip(blobs)
                .any(|(status, blob)| status.blob != *blob || !status.blob.valid())
        {
            return Err(invalid_response());
        }
        Ok(result)
    }
    pub async fn read(
        &self,
        blob: &BlobDescriptor,
        offset: u64,
        max_bytes: usize,
    ) -> Result<Vec<u8>, BackendError> {
        if offset > blob.size || max_bytes == 0 || max_bytes > 512 * 1024 {
            return Err(invalid_request());
        }
        let value = self
            .client
            .call(
                &self.grant,
                "read",
                object([
                    ("blob", descriptor_value(blob)?),
                    ("offset", offset.into()),
                    ("maxBytes", JsonValue::from(max_bytes)),
                ]),
            )
            .await?;
        if value.as_object().is_none_or(|v| v.len() != 1) {
            return Err(invalid_response());
        }
        let text = field(&value, "data")?
            .as_str()
            .filter(|s| s.len() <= 699052)
            .ok_or_else(invalid_response)?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(text)
            .map_err(|_| invalid_response())?;
        if bytes.len() != max_bytes.min((blob.size - offset) as usize) {
            return Err(invalid_response());
        }
        Ok(bytes)
    }
    /// Initial and coalesced invalidations mean requery; reconnect by subscribing
    /// again and requerying. No cursor is a durable availability ledger.
    pub async fn subscribe(&self) -> Result<BlobSubscription, BackendError> {
        Ok(BlobSubscription {
            inner: self
                .client
                .subscribe(&self.grant, object([("method", "subscribe".into())]))
                .await?,
        })
    }
}
pub struct BlobSubscription {
    inner: CapabilitySubscription,
}
impl BlobSubscription {
    pub async fn next(&mut self) -> Option<Result<(), BackendError>> {
        self.inner.recv().await.map(|result| {
            result.and_then(|value| {
                if value.as_object().is_some_and(|v| v.len() == 1)
                    && value.get("kind").and_then(JsonValue::as_str) == Some("changed")
                {
                    Ok(())
                } else {
                    Err(invalid_response())
                }
            })
        })
    }
    pub async fn close(&mut self) {
        self.inner.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn strict_blob_values_refuse_unknown_fields_hashes_states_reasons_and_acks() {
        let blob = json!({"blobId":"a".repeat(64),"sha256":"b".repeat(64),"size":0});
        assert!(decode_descriptor(blob.clone()).is_ok());
        let mut forged = blob.clone();
        forged["workspace"] = "foreign".into();
        assert!(decode_descriptor(forged).is_err());
        let mut upper = blob.clone();
        upper["blobId"] = "A".repeat(64).into();
        assert!(decode_descriptor(upper).is_err());
        for (state, reason) in [("unknown", "none"), ("present", "invented")] {
            assert!(
                serde_json::from_value::<BlobStatus>(
                    json!({"blob":blob,"state":state,"reason":reason})
                )
                .is_err()
            );
        }
        assert!(ack(json!({"present":true})).is_err());
        assert!(ack(json!({})).is_ok());
        assert!(!valid_owner(&"é".repeat(65)));
        assert!(!valid_owner("x\0"));
    }
}
