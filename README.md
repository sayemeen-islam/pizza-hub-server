# PizzaHub — Server

## 1. Project Name and Description

**PizzaHub Server** is the Express.js backend for the PizzaHub pizza ordering and delivery marketplace. It provides the REST APIs for users, menu items, orders, vendor subscriptions and payments, and admin operations. This repository contains only the server; the web interface is in the client repository.

## 2. Important Features

- User profile endpoints with role-based authorization (customer, vendor, admin)
- Menu item APIs: public approved items with search, filtering, price sorting and pagination; vendor CRUD with ownership checks and the Free-plan active-item limit; admin approval workflow (pending/approved/rejected/inactive)
- Order APIs: customer order creation/history/cancellation, vendor accept/reject, admin order overview
- Vendor Premium subscription via Stripe Checkout, verified server-side before activation (customer pizza orders do not use Stripe)
- Dashboard statistics for customer, vendor, and admin roles
- Admin APIs for users, menu items, and transactions

## 3. Technology Stack

Main npm packages (from `package.json`):

- `express` ^5.3.0
- `mongodb` ^7.10.0
- `cors`
- `dotenv`
- `jose` (JWT verification against Better Auth's JWKS endpoint)
- `stripe`

## 4. Installation Steps

```bash
git clone https://github.com/sayemeen-islam/pizza-hub-server.git
cd pizza-hub-server
npm install
```

Create a `.env` file in this directory with the variables listed in section 8.

## 5. How to Run Locally

There is no `start`/`dev` script in `package.json`; run the entry point directly:

```bash
node index.js   # http://localhost:8000 (or $PORT if set)
```

## 6. Live Website Link

https://pizza-hub-server-one.vercel.app

## 7. Client and Server Repository Links

- Client repository: https://github.com/sayemeen-islam/pizza-hub
- Server repository: https://github.com/sayemeen-islam/pizza-hub-server

## 8. Environment Variables

Create `.env` in this repository with these variable **names** (values are configured per environment and are not documented here):

```
MONGODB_URI=
CLIENT_URL=
STRIPE_SECRET_KEY=
STRIPE_PRICE_ID=
PORT=
```

Notes:

- `CLIENT_URL` is the deployed client origin; include the scheme (for example `https://…` in production).
- `STRIPE_SECRET_KEY` must remain server-side only.
- `PORT` is optional and defaults to 8000.
