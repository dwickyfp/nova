//! LakeSpace plans on a distributed runtime (ADR-003 D1, Ballista).
//!
//! A distributed query leaves the client as a logical plan; the scheduler
//! plans it and sends each stage to executors as a physical plan. Both cross
//! the wire through extension codecs. [`LakeSpaceLogicalCodec`] and
//! [`LakeSpacePhysicalCodec`] write every LakeSpace function's definition next to its
//! name and rebuild the function from it, so:
//!
//! - an executor needs no LakeSpace function registry;
//! - a LakeSpace function is never resolved to a DataFusion function of the same
//!   name (`GREATEST` and `LEAST` are null-strict in LakeSpace);
//! - a cast from `VARIANT` keeps its target type.
//!
//! Session functions (`CURRENT_ROLE`, `CURRENT_TIMESTAMP`, `CURRENT_QUERY_ID`
//! and the rest) are folded to literals on the client before the plan leaves
//! it, so every worker sees the same values. Everything else the codecs pass
//! to the codec they wrap.

use std::fmt;
use std::sync::Arc;

use arrow::datatypes::{Field, SchemaRef};
use datafusion::catalog::TableProvider;
use datafusion::common::{DataFusionError, Result as DfResult, TableReference, internal_err};
use datafusion::datasource::file_format::FileFormatFactory;
use datafusion::execution::{SessionStateDefaults, TaskContext};
use datafusion::logical_expr::{AggregateUDF, Extension, LogicalPlan, ScalarUDF, WindowUDF};
use datafusion::physical_expr_common::physical_expr::PhysicalExpr;
use datafusion::physical_expr_common::physical_expr::proto_decode::PhysicalExprDecodeCtx;
use datafusion::physical_expr_common::physical_expr::proto_encode::PhysicalExprEncodeCtx;
use datafusion::physical_plan::ExecutionPlan;
use datafusion_proto::logical_plan::LogicalExtensionCodec;
use datafusion_proto::physical_plan::{PhysicalExtensionCodec, PhysicalProtoConverterExtension};
use datafusion_proto::protobuf;
use prost::Message;

use super::{context, datetime, flatten, object, sample, semantics, variant};

/// Marks a function definition written by LakeSpace.
const MAGIC: &[u8] = b"lakespace1";

/// Every LakeSpace function a plan can carry that has no parameters beyond its
/// name. Built afresh for each lookup: a function with per-plan state
/// (FLATTEN's sequence) starts clean.
fn shippable() -> Vec<ScalarUDF> {
    let mut out: Vec<ScalarUDF> = variant::udfs()
        .into_iter()
        .chain(variant::internal())
        .chain(datetime::udfs())
        .chain(object::udfs())
        .chain(flatten::udfs())
        .chain(flatten::internal())
        .chain(semantics::internal())
        .chain(sample::internal())
        .chain([
            context::uuid_random(),
            context::uuid_from_text(false),
            context::uuid_from_text(true),
            context::uuid_to_text(),
        ])
        .collect();
    for f in SessionStateDefaults::default_scalar_functions() {
        if matches!(f.name(), "greatest" | "least") {
            out.push(semantics::null_strict(f));
        }
    }
    out
}

/// Writes `udf`'s definition to `buf` when it is a LakeSpace function.
fn encode(udf: &ScalarUDF, buf: &mut Vec<u8>) -> DfResult<bool> {
    if let Some(target) = variant::variant_cast_target(udf) {
        buf.extend_from_slice(MAGIC);
        protobuf::Field::try_from(target.as_ref())?
            .encode(buf)
            .map_err(|e| DataFusionError::External(Box::new(e)))?;
        return Ok(true);
    }
    let lakespace =
        semantics::is_null_strict(udf) || shippable().iter().any(|f| f.name() == udf.name());
    if lakespace {
        buf.extend_from_slice(MAGIC);
    }
    Ok(lakespace)
}

/// True when the codecs carry `udf` as a LakeSpace function.
pub(crate) fn carries(udf: &ScalarUDF) -> bool {
    encode(udf, &mut Vec::new()).unwrap_or(false)
}

/// Rebuilds a LakeSpace function from the definition [`encode`] wrote; `None`
/// when `buf` was not written by LakeSpace.
fn decode(name: &str, buf: &[u8]) -> Option<DfResult<Arc<ScalarUDF>>> {
    let definition = buf.strip_prefix(MAGIC)?;
    Some(decode_lakespace(name, definition))
}

fn decode_lakespace(name: &str, definition: &[u8]) -> DfResult<Arc<ScalarUDF>> {
    let safe = match name {
        "lakespace$variant_cast" => Some(false),
        "lakespace$variant_try_cast" => Some(true),
        _ => None,
    };
    if let Some(safe) = safe {
        let field = protobuf::Field::decode(definition)
            .map_err(|e| DataFusionError::External(Box::new(e)))?;
        let target = Field::try_from(&field)?;
        return Ok(Arc::new(variant::variant_cast(Arc::new(target), safe)));
    }
    match shippable().into_iter().find(|f| f.name() == name) {
        Some(f) => Ok(Arc::new(f)),
        None => {
            internal_err!("the plan names a LakeSpace function {name} this worker does not have")
        }
    }
}

/// A logical plan codec that carries LakeSpace functions and passes everything
/// else to `inner`.
pub struct LakeSpaceLogicalCodec {
    inner: Arc<dyn LogicalExtensionCodec>,
}

impl LakeSpaceLogicalCodec {
    pub fn new(inner: Arc<dyn LogicalExtensionCodec>) -> Self {
        LakeSpaceLogicalCodec { inner }
    }
}

impl fmt::Debug for LakeSpaceLogicalCodec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LakeSpaceLogicalCodec")
            .field("inner", &self.inner)
            .finish()
    }
}

impl LogicalExtensionCodec for LakeSpaceLogicalCodec {
    fn try_decode(
        &self,
        buf: &[u8],
        inputs: &[LogicalPlan],
        ctx: &TaskContext,
    ) -> DfResult<Extension> {
        self.inner.try_decode(buf, inputs, ctx)
    }

    fn try_encode(&self, node: &Extension, buf: &mut Vec<u8>) -> DfResult<()> {
        self.inner.try_encode(node, buf)
    }

    fn try_decode_table_provider(
        &self,
        buf: &[u8],
        table_ref: &TableReference,
        schema: SchemaRef,
        ctx: &TaskContext,
    ) -> DfResult<Arc<dyn TableProvider>> {
        self.inner
            .try_decode_table_provider(buf, table_ref, schema, ctx)
    }

    fn try_encode_table_provider(
        &self,
        table_ref: &TableReference,
        node: Arc<dyn TableProvider>,
        buf: &mut Vec<u8>,
    ) -> DfResult<()> {
        self.inner.try_encode_table_provider(table_ref, node, buf)
    }

    fn try_decode_file_format(
        &self,
        buf: &[u8],
        ctx: &TaskContext,
    ) -> DfResult<Arc<dyn FileFormatFactory>> {
        self.inner.try_decode_file_format(buf, ctx)
    }

    fn try_encode_file_format(
        &self,
        buf: &mut Vec<u8>,
        node: Arc<dyn FileFormatFactory>,
    ) -> DfResult<()> {
        self.inner.try_encode_file_format(buf, node)
    }

    fn try_decode_udf(&self, name: &str, buf: &[u8]) -> DfResult<Arc<ScalarUDF>> {
        decode(name, buf).unwrap_or_else(|| self.inner.try_decode_udf(name, buf))
    }

    fn try_encode_udf(&self, node: &ScalarUDF, buf: &mut Vec<u8>) -> DfResult<()> {
        if encode(node, buf)? {
            return Ok(());
        }
        self.inner.try_encode_udf(node, buf)
    }

    fn try_decode_udaf(&self, name: &str, buf: &[u8]) -> DfResult<Arc<AggregateUDF>> {
        self.inner.try_decode_udaf(name, buf)
    }

    fn try_encode_udaf(&self, node: &AggregateUDF, buf: &mut Vec<u8>) -> DfResult<()> {
        self.inner.try_encode_udaf(node, buf)
    }

    fn try_decode_udwf(&self, name: &str, buf: &[u8]) -> DfResult<Arc<WindowUDF>> {
        self.inner.try_decode_udwf(name, buf)
    }

    fn try_encode_udwf(&self, node: &WindowUDF, buf: &mut Vec<u8>) -> DfResult<()> {
        self.inner.try_encode_udwf(node, buf)
    }
}

/// A physical plan codec that carries LakeSpace functions and passes everything
/// else to `inner`.
pub struct LakeSpacePhysicalCodec {
    inner: Arc<dyn PhysicalExtensionCodec>,
}

impl LakeSpacePhysicalCodec {
    pub fn new(inner: Arc<dyn PhysicalExtensionCodec>) -> Self {
        LakeSpacePhysicalCodec { inner }
    }
}

impl fmt::Debug for LakeSpacePhysicalCodec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LakeSpacePhysicalCodec")
            .field("inner", &self.inner)
            .finish()
    }
}

impl PhysicalExtensionCodec for LakeSpacePhysicalCodec {
    fn try_decode(
        &self,
        buf: &[u8],
        inputs: &[Arc<dyn ExecutionPlan>],
        ctx: &TaskContext,
        proto_converter: &dyn PhysicalProtoConverterExtension,
    ) -> DfResult<Arc<dyn ExecutionPlan>> {
        self.inner.try_decode(buf, inputs, ctx, proto_converter)
    }

    fn try_encode(
        &self,
        node: Arc<dyn ExecutionPlan>,
        buf: &mut Vec<u8>,
        proto_converter: &dyn PhysicalProtoConverterExtension,
    ) -> DfResult<()> {
        self.inner.try_encode(node, buf, proto_converter)
    }

    fn try_decode_udf(&self, name: &str, buf: &[u8]) -> DfResult<Arc<ScalarUDF>> {
        decode(name, buf).unwrap_or_else(|| self.inner.try_decode_udf(name, buf))
    }

    fn try_encode_udf(&self, node: &ScalarUDF, buf: &mut Vec<u8>) -> DfResult<()> {
        if encode(node, buf)? {
            return Ok(());
        }
        self.inner.try_encode_udf(node, buf)
    }

    fn try_decode_expr(
        &self,
        buf: &[u8],
        inputs: &[Arc<dyn PhysicalExpr>],
        ctx: &PhysicalExprDecodeCtx<'_>,
    ) -> DfResult<Arc<dyn PhysicalExpr>> {
        self.inner.try_decode_expr(buf, inputs, ctx)
    }

    fn try_encode_expr(
        &self,
        node: &Arc<dyn PhysicalExpr>,
        buf: &mut Vec<u8>,
        ctx: &PhysicalExprEncodeCtx<'_>,
    ) -> DfResult<()> {
        self.inner.try_encode_expr(node, buf, ctx)
    }

    fn try_decode_udaf(&self, name: &str, buf: &[u8]) -> DfResult<Arc<AggregateUDF>> {
        self.inner.try_decode_udaf(name, buf)
    }

    fn try_encode_udaf(&self, node: &AggregateUDF, buf: &mut Vec<u8>) -> DfResult<()> {
        self.inner.try_encode_udaf(node, buf)
    }

    fn try_decode_udwf(&self, name: &str, buf: &[u8]) -> DfResult<Arc<WindowUDF>> {
        self.inner.try_decode_udwf(name, buf)
    }

    fn try_encode_udwf(&self, node: &WindowUDF, buf: &mut Vec<u8>) -> DfResult<()> {
        self.inner.try_encode_udwf(node, buf)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::datatypes::{DataType, Field};

    use super::{decode, encode, shippable};
    use crate::plan::{semantics, variant};

    #[test]
    fn lakespace_functions_round_trip_by_definition() {
        for f in shippable() {
            let mut buf = vec![];
            assert!(encode(&f, &mut buf).unwrap(), "{}", f.name());
            let back = decode(f.name(), &buf).unwrap().unwrap();
            assert_eq!(back.name(), f.name());
        }
        let cast = variant::variant_cast(Arc::new(Field::new("t", DataType::Int64, true)), true);
        let mut buf = vec![];
        assert!(encode(&cast, &mut buf).unwrap());
        let back = decode(cast.name(), &buf).unwrap().unwrap();
        assert_eq!(
            variant::variant_cast_target(&back).unwrap().data_type(),
            &DataType::Int64
        );
        let greatest = shippable()
            .into_iter()
            .find(|f| f.name() == "greatest")
            .unwrap();
        assert!(semantics::is_null_strict(&greatest));
    }

    #[test]
    fn other_functions_pass_through() {
        let abs = datafusion::functions::math::abs();
        let mut buf = vec![];
        assert!(!encode(&abs, &mut buf).unwrap());
        assert!(buf.is_empty());
        assert!(decode("abs", &[]).is_none());
    }
}
