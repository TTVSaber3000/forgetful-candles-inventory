# Forgetful Candles Inventory Manager

Mobile-first inventory web app with cloud PostgreSQL storage, UPC/QR camera scanning, custom QR generation, manual stock adjustments, low-stock dashboard, movement history, and CSV export.

## Stack
- Node.js + Express API
- PostgreSQL database
- Browser camera scanning using html5-qrcode (loaded from CDN)
- Installable progressive web app (PWA)

## Run locally
1. Install Node.js 20+ and PostgreSQL.
2. Create a database and set `DATABASE_URL` to its PostgreSQL connection string.
3. Run `npm install`.
4. Run `npm start`.
5. Open `http://localhost:3000`.

For phone camera use, serve over HTTPS (or localhost during local development). The camera permission is granted by the browser.

## Deploy on Render
- Push this folder to a Git repository.
- Create a Render PostgreSQL database in the same workspace and region.
- Create a Render Web Service from the repository, runtime Node, build command `npm install`, start command `npm start`, health check `/api/health`.
- Set `DATABASE_URL` to the database's **internal** connection string.
- Use a persistent managed database; do not use local filesystem storage for inventory records.

## Data behavior
Sales are not connected and never deduct stock automatically. Stock changes are explicit manual adjustments with a reason and audit history. Products default to Home / Storage as the single inventory location.

## Important before public use
This starter does not yet include user sign-in or role-based access. Keep the service private until authentication is added, or add an access-control layer before entering business-sensitive inventory data. Add regular database backups and test restore before relying on it operationally.
