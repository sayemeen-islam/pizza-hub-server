# PizzaHub — Server (Express API)

Single Express service for all PizzaHub business APIs. Next.js handles auth/session UI via Better Auth; this server verifies the Better Auth JWT (remote JWKS) and enforces roles/ownership.

## Run locally

```bash
npm install
node index.js    # http://localhost:8000
```

## Environment variables (`.env`, server-side only)

```
MONGODB_URI=
CLIENT_URL=http://localhost:3000
STRIPE_SECRET_KEY=
STRIPE_PRICE_ID=price_1UmZ8gCbPBQdlhLAu3Hndnhc
```

`CLIENT_URL` must include the scheme (it is the JWT issuer/audience and CORS origin). In production set it to the deployed client URL.

## API summary

All responses: `{ success, data?, message?, pagination? }`.

| Area | Endpoints |
|---|---|
| Users | `GET/PATCH /api/users/me` (name/image/businessName only — role & subscription are never client-editable) |
| Public menu | `GET /api/menu-items` (search/category/location/price range/sort/pagination, approved+available only), `GET /api/menu-items/:id` |
| Vendor menu | `POST /api/menu-items`, `GET /api/menu-items/my`, `PATCH/DELETE /api/menu-items/:id` (ownership checked; substantive edits to approved items return to `pending`; Free plan capped at 3 active/pending items server-side) |
| Admin menu | `GET /api/admin/menu-items`, `PATCH /api/admin/menu-items/:id` (approve/reject/inactive; approval respects Free limit), `DELETE /api/admin/menu-items/:id` |
| Orders | `POST /api/orders` (customer; validates item approved+available, date, duplicates → 409), `GET /api/orders/customer/my`, `GET /api/orders/vendor/my`, `GET /api/admin/orders`, `GET /api/orders/:id`, `PATCH /api/orders/customer/:id/cancel` (pending only), `PATCH /api/orders/vendor/:id` (accept/reject, pending only) |
| Stripe | `POST /api/stripe/create-checkout-session` (vendor-only), `POST /api/stripe/verify-success` (server re-verifies session with Stripe, idempotent transaction + premium activation), `GET /api/stripe/subscription` |
| Stats/Admin | `GET /api/stats/customer|vendor|admin`, `GET /api/admin/users` (search/role), `GET /api/admin/transactions` |

Auth: `verifyToken` (JWKS signature + issuer/audience + expiry → 401) then `verifyCustomer|verifyVendor|verifyAdmin` (→ 403). Blocked users are rejected. Expired premium is treated as free.

Collections: `user` (Better Auth, singular name from its Mongo adapter), `menuItems`, `orders`, `transactions` (unique index on `stripeSessionId`). MongoDB client is a cached singleton; indexes are created on first connect.

Stripe webhooks are intentionally **not** implemented (mentor guidance): activation happens only after server-side Checkout Session verification on the success redirect. Customer pizza orders never touch Stripe.

Deploy: Vercel (`vercel.json` routes all traffic to `index.js`); set the env vars above for production.

Demo accounts (1 admin, 3 vendors, 3 customers, common demo password) are seeded from the client repo — see "Demo Credentials" in `pizza-hub/README.md` and run `node --env-file=.env scripts/seed-demo.mjs` from `pizza-hub/`.
