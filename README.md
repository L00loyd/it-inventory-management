# IT Inventory Management

Node.js + Express API with a plain HTML/CSS/JavaScript front end, backed by a
**cloud PostgreSQL database**. Supports full CRUD on products.

## Data model (Task 1)

`categories` 1—N `products` N—1 `suppliers`, and `products` 1—N `stock_transactions`.
The tables are created automatically on start-up from `db/schema.sql`.

## Login and permissions

Every `/api` route except `/api/health` and the login routes needs a login.
* `admin` (password in `ADMIN_PASSWORD`): can read and change data.
* `viewer` (password in `VIEWER_PASSWORD`, optional): read only. Writes return 403.
* A login creates a signed session cookie (HttpOnly, SameSite=Strict, Secure on HTTPS, 8 hours).
* 5 failed logins from one address lock that address for 15 minutes (429).
* The server **refuses to start** unless `SESSION_SECRET` (32+ characters) and `ADMIN_PASSWORD` (8+) are set.

Set these in Render > Environment before deploying. Create the secret with
`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

## API

| Operation | Method and path | Success | Errors |
|-----------|-----------------|---------|--------|
| Create | `POST /api/products` | 201 + product | 400 invalid input, 409 duplicate SKU |
| Read all | `GET /api/products` | 200 + array | |
| Read one | `GET /api/products/:id` | 200 + product | 400 bad id, 404 not found |
| Update | `PUT /api/products/:id` | 200 + product | 400, 404, 409 |
| Delete | `DELETE /api/products/:id` | 200 + deleted product | 400, 404 |
| Login / logout / who am I | `POST /api/login`, `POST /api/logout`, `GET /api/session` | 200 | 401 wrong login, 429 too many tries |
| Health | `GET /api/health` | 200 `{database:"connected"}` | 503 database down |
| Upload photo | `PUT /api/products/:id/image` (raw JPEG/PNG/WebP, max 2 MB) | 200 | 400 fake file, 404, 413 too big, 415 wrong type, 503 storage off |
| Get photo | `GET /api/products/:id/image` | 302 to a 5-minute signed link | 404 no photo, 503 storage off |

Body for POST/PUT (JSON): `sku, product_name, category, supplier, unit_price, stock_quantity, reorder_level`.
Category and supplier are sent by name and must already exist. PUT replaces all fields.
A stock quantity change is logged in `stock_transactions` (IN / OUT). Deleting a product
also deletes its stock history.

## Cloud database setup

1. Create a PostgreSQL database in the cloud (AWS RDS for PostgreSQL as in Task 2, or a free
   service such as Neon, Supabase or Render Postgres) and copy its connection string.
2. Make sure the database accepts connections from where the app runs (security group /
   allowed IPs). Never make a database open to everyone for longer than a short test.
3. Local run:
   ```
   cp .env.example .env      # then put your DATABASE_URL in .env
   npm install
   npm start                 # tables are created on first start
   ```
4. Render: **Environment** tab -> add `DATABASE_URL` (secret). Build command `npm install`,
   start command `npm start`. Redeploy.

### TLS

Connections to remote databases use TLS with certificate checking. If the provider's
certificate is not trusted by Node (AWS RDS needs its own CA bundle), you get a
"self-signed certificate" error: set `DATABASE_SSL=no-verify` (still encrypted, but the server
identity is not checked). For a local database set `DATABASE_SSL=false`.

## Object storage for product photos (Task 4 iii)

Photos are stored in a **private** S3 bucket, not in the database. PostgreSQL keeps only the
object key (`products.image_key`). The server checks the type, size and file header before
saving, generates the file name itself, and shows photos through signed links that expire
after 5 minutes. Deleting a product removes its photo.

1. Create a private bucket (Block all public access = ON) in AWS S3, or any S3-compatible service.
2. Create an access key whose permissions allow only `s3:PutObject`, `s3:GetObject` and
   `s3:DeleteObject` on that bucket (never use root or admin keys).
3. In Render > Environment add `S3_BUCKET`, `S3_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`
   (and `S3_ENDPOINT` for non-AWS services). No bucket CORS setting is needed because the browser
   never talks to the bucket for uploads.
4. Open `/api/health`: it should show `"storage":"configured"`.

Minimal IAM policy (replace YOUR-BUCKET):
```json
{ "Version": "2012-10-17",
  "Statement": [{ "Effect": "Allow",
    "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
    "Resource": "arn:aws:s3:::YOUR-BUCKET/products/*" }] }
```

## Tests and evidence

```
npm test                                   # 12 database + 9 storage + 10 security tests (storage tests skip if S3_BUCKET is empty)
DEMO_PASSWORD=your-admin-password ./scripts/crud-demo.sh https://YOUR-APP   # each CRUD call with its HTTP status
```
`db/evidence-queries.sql` has SELECT statements to screenshot the stored records.
The tests only touch rows whose SKU starts with `TST-`, but run them against a test
database rather than production data.
