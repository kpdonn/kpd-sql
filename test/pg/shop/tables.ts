import { column, t, table } from "../../../src/index.ts"

export const Customer = table({
  name: "customer",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    email: column(t.text),
    name: column(t.text),
    referredBy: column(t.int, "referred_by").nullable(),
    vip: column(t.bool).hasDefault(),
    joinedAt: column(t.timestamptz, "joined_at").hasDefault(),
    prefs: column(t.jsonb<{ newsletter: boolean }>()).nullable(),
  },
})

export const Product = table({
  name: "product",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    sku: column(t.text),
    name: column(t.text),
    price: column(t.numeric),
    stock: column(t.int).hasDefault(),
    weightMg: column(t.bigint, "weight_mg").nullable(),
  },
})

export const Order = table({
  name: "order",
  columns: {
    id: column(t.int).primaryKey().hasDefault(),
    customerId: column(t.int, "customer_id"),
    placedOn: column(t.date, "placed_on"),
    note: column(t.text).nullable(),
  },
})

export const OrderLine = table({
  name: "order_line",
  columns: {
    orderId: column(t.int, "order_id"),
    productId: column(t.int, "product_id"),
    quantity: column(t.int),
  },
})
