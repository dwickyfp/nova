"""validate_bound_select: one SELECT inside an agent's table binding (frame 11a)."""



from app.sql_frontend.binding.models import TableName

PHYSICAL = {
    "sales_db.refunds": ("refund_id", "order_id", "amount", "reason", "customer_email"),
    "sales_db.orders": ("order_id", "plan", "region", "total"),
    "hr_db.salaries": ("person", "salary"),
}
BINDINGS = {
    "sales_db.refunds": frozenset({"refund_id", "order_id", "amount", "reason"}),
    "sales_db.orders": frozenset({"order_id", "plan", "region", "total"}),
}


async def _columns(name: TableName) -> tuple[str, ...]:
    return PHYSICAL.get(f"{name.database}.{name.table}", ())
