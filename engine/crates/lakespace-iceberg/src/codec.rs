//! Logical and physical extension codecs for Ballista.
//!
//! Both wrap Ballista's default codecs: LakeSpace payloads start with
//! [`descriptor::MAGIC`]; everything else goes to Ballista unchanged. Register
//! the same codecs, in the same order, in client, scheduler and executors.

use std::fmt;
use std::sync::Arc;

use ballista_core::serde::{BallistaLogicalExtensionCodec, BallistaPhysicalExtensionCodec};
use datafusion::arrow::datatypes::SchemaRef;
use datafusion::catalog::TableProvider;
use datafusion::common::TableReference;
use datafusion::error::{DataFusionError, Result};
use datafusion::execution::TaskContext;
use datafusion::logical_expr::{Extension, LogicalPlan};
use datafusion::physical_plan::ExecutionPlan;
use datafusion_proto::logical_plan::LogicalExtensionCodec;
use datafusion_proto::physical_plan::{PhysicalExtensionCodec, PhysicalProtoConverterExtension};
use prost::Message;

use crate::descriptor::{self, KIND_SCAN_EXEC, KIND_TABLE_PROVIDER, ScanDescriptor, TableBinding};
use crate::exec::LakeSpaceDistributedIcebergScanExec;
use crate::planner::{decode_schema, encode_schema};
use crate::provider::LakeSpaceIcebergTableProvider;

/// Optional observer of every payload the codecs produce, for tests that
/// prove no secret reaches the wire.
pub trait PayloadObserver: Send + Sync {
    fn observe(&self, kind: &'static str, bytes: &[u8]);
}

#[derive(Clone, Default)]
pub struct LakeSpaceLogicalCodec {
    inner: Arc<BallistaLogicalExtensionCodec>,
    observer: Option<Arc<dyn PayloadObserver>>,
}

impl LakeSpaceLogicalCodec {
    pub fn with_observer(observer: Arc<dyn PayloadObserver>) -> Self {
        Self {
            observer: Some(observer),
            ..Self::default()
        }
    }
}

impl fmt::Debug for LakeSpaceLogicalCodec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LakeSpaceLogicalCodec")
    }
}

/// Table provider payload: the binding plus the bound Arrow schema.
#[derive(Clone, PartialEq, Message)]
struct ProviderPayload {
    #[prost(message, optional, tag = "1")]
    binding: Option<TableBinding>,
    #[prost(bytes = "vec", tag = "2")]
    arrow_schema: Vec<u8>,
}

impl LogicalExtensionCodec for LakeSpaceLogicalCodec {
    fn try_decode(
        &self,
        buf: &[u8],
        inputs: &[LogicalPlan],
        ctx: &TaskContext,
    ) -> Result<Extension> {
        self.inner.try_decode(buf, inputs, ctx)
    }

    fn try_encode(&self, node: &Extension, buf: &mut Vec<u8>) -> Result<()> {
        self.inner.try_encode(node, buf)?;
        if let Some(o) = &self.observer {
            o.observe("logical-extension", buf);
        }
        Ok(())
    }

    fn try_decode_table_provider(
        &self,
        buf: &[u8],
        table_ref: &TableReference,
        schema: SchemaRef,
        ctx: &TaskContext,
    ) -> Result<Arc<dyn TableProvider>> {
        if !descriptor::is_lakespace_payload(buf) {
            return self
                .inner
                .try_decode_table_provider(buf, table_ref, schema, ctx);
        }
        let body = descriptor::open(KIND_TABLE_PROVIDER, buf)?;
        let payload = ProviderPayload::decode(body.as_slice())
            .map_err(|e| DataFusionError::Internal(format!("bad table provider payload: {e}")))?;
        let binding = payload.binding.ok_or_else(|| {
            DataFusionError::Internal("table provider payload has no binding".into())
        })?;
        let bound_schema = decode_schema(&payload.arrow_schema)?;
        Ok(Arc::new(LakeSpaceIcebergTableProvider::from_binding(
            binding,
            bound_schema,
        )))
    }

    fn try_encode_table_provider(
        &self,
        table_ref: &TableReference,
        node: Arc<dyn TableProvider>,
        buf: &mut Vec<u8>,
    ) -> Result<()> {
        let Some(provider) = node.downcast_ref::<LakeSpaceIcebergTableProvider>() else {
            return self.inner.try_encode_table_provider(table_ref, node, buf);
        };
        let payload = ProviderPayload {
            binding: Some(provider.binding().clone()),
            arrow_schema: encode_schema(&provider.schema())?,
        };
        descriptor::seal(KIND_TABLE_PROVIDER, payload.encode_to_vec(), buf);
        if let Some(o) = &self.observer {
            o.observe("table-provider", buf);
        }
        Ok(())
    }
}

#[derive(Clone, Default)]
pub struct LakeSpacePhysicalCodec {
    inner: Arc<BallistaPhysicalExtensionCodec>,
    observer: Option<Arc<dyn PayloadObserver>>,
}

impl LakeSpacePhysicalCodec {
    pub fn with_observer(observer: Arc<dyn PayloadObserver>) -> Self {
        Self {
            observer: Some(observer),
            ..Self::default()
        }
    }
}

impl fmt::Debug for LakeSpacePhysicalCodec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("LakeSpacePhysicalCodec")
    }
}

impl PhysicalExtensionCodec for LakeSpacePhysicalCodec {
    fn try_decode(
        &self,
        buf: &[u8],
        inputs: &[Arc<dyn ExecutionPlan>],
        ctx: &TaskContext,
        proto_converter: &dyn PhysicalProtoConverterExtension,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        if !descriptor::is_lakespace_payload(buf) {
            return self.inner.try_decode(buf, inputs, ctx, proto_converter);
        }
        if !inputs.is_empty() {
            return Err(DataFusionError::Internal(
                "LakeSpace scan has no inputs".into(),
            ));
        }
        let body = descriptor::open(KIND_SCAN_EXEC, buf)?;
        let desc = ScanDescriptor::decode(body.as_slice())
            .map_err(|e| DataFusionError::Internal(format!("bad scan descriptor: {e}")))?;
        Ok(Arc::new(LakeSpaceDistributedIcebergScanExec::try_new(
            desc,
        )?))
    }

    fn try_encode(
        &self,
        node: Arc<dyn ExecutionPlan>,
        buf: &mut Vec<u8>,
        proto_converter: &dyn PhysicalProtoConverterExtension,
    ) -> Result<()> {
        if let Some(scan) = node.downcast_ref::<LakeSpaceDistributedIcebergScanExec>() {
            descriptor::seal(KIND_SCAN_EXEC, scan.descriptor().encode_to_vec(), buf);
            if let Some(o) = &self.observer {
                o.observe("scan-exec", buf);
            }
            return Ok(());
        }
        self.inner.try_encode(node, buf, proto_converter)?;
        if let Some(o) = &self.observer {
            o.observe("ballista-physical", buf);
        }
        Ok(())
    }
}
