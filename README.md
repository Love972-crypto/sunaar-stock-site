# Sunaar Stock Site

**Live jewellery stock of every showroom, with photos, on one fast page.** A small, staff-only
website that reads the showroom billing database (JewelDB on Microsoft SQL Server) and lets staff
search and filter every piece in stock — by showroom, category, weight, karat — and see its photo.

![Node.js](https://img.shields.io/badge/Node.js-Express_4-339933?logo=node.js&logoColor=white)
![SQL Server](https://img.shields.io/badge/SQL_Server-read--only-CC2927?logo=microsoftsqlserver&logoColor=white)
![sharp](https://img.shields.io/badge/sharp-WebP_images-99CC00)
![PM2](https://img.shields.io/badge/PM2-nginx-2B037A?logo=pm2&logoColor=white)

> **Note on secrets.** No passwords, user lists or `.env` files are in this repository; server
> addresses were replaced with `***REDACTED***`. You create your own `.env` and login file (see below).

---

## What staff can do

- **See every piece in stock** across all showrooms: tag ID, showroom, category, product,
  karat, net weight, gross weight, diamond carats and manufacturing type — with a photo.
- **Filter** (multi-select, each option shows a live count): showroom, category, sub-category
  (with its own search box), weight, karat / purity, manufacturing type, and "hide pieces with
  no photo".
- **Weight filter**: switch between net and gross weight, pick ready ranges
  (0–2, 2–5, 5–10, 10–20, 20–50, 50+ g) or type your own min / max.
- **Search** by tag ID, product or category; **sort** by tag ID or weight.
- **Totals** for the current filter: number of pieces, total net grams, total gross grams.
- **Infinite scroll** (60 pieces at a time). Filters are kept in the address bar, so a filtered
  view can be bookmarked or shared with a colleague.
- **Click a piece** to see the full-size photo and every field from the database.
- The header shows how many pieces are loaded and when the data was last refreshed; a
  **Refresh** button reloads it on demand. Works on mobile (filter drawer).
- **Login** with a user ID and password, with "keep me signed in on this device".

## How it works

```mermaid
flowchart LR
    DB[(JewelDB<br/>SQL Server)]
    subgraph "server.mjs (Express)"
      LOAD[Stock loader<br/>every 30 min]
      MEM[In-memory stock list]
      IMG[Photo service<br/>sharp → WebP]
      AUTH[Login + signed cookie]
    end
    CACHE[(cache/<br/>thumb · full)]
    BROWSER[Browser<br/>public/app.js]

    DB -- SP_StockReportsAllBranchsInHo --> LOAD --> MEM
    DB -- SP_GetStockImages per tag --> IMG --> CACHE
    BROWSER -- /api/stock, /api/item --> MEM
    BROWSER -- /api/image --> CACHE
    BROWSER -- /api/login --> AUTH
```

1. **Loading stock.** On start-up, and then every `REFRESH_MIN` minutes (default 30), the server
   runs the stored procedure `SP_StockReportsAllBranchsInHo` (about 70 seconds) and keeps the
   result **in memory**. Columns are recognised by name patterns, total rows are skipped and
   duplicates removed. The database is **only read, never written**.
2. **Hiding sensitive fields.** Vendor, age-in-stock and any cost / rate / value / price columns
   are **never sent to the browser**.
3. **Answering the page.** Filtering, sorting, totals and facet counts are all done on the
   in-memory list, so the page is fast even with tens of thousands of pieces.
4. **Photos on demand.** The first time a photo is asked for, `SP_GetStockImages` fetches it,
   **sharp** converts it to WebP in two sizes (480 px thumbnail, 1600 px full) and saves them in
   `cache/`. After that it is served from disk. Pieces without a photo are remembered so the
   database is not asked again. Old BMP photos are decoded by a small built-in BMP reader.
   At most 4 photo look-ups hit the database at once.
5. **Login.** Users and passwords live in an Apache-style `htpasswd` file (`$apr1$` hashes). After a
   correct password the server sets a **signed, HttpOnly cookie** (12 hours, or 30 days with
   "keep me signed in"). Removing a user from the file signs them out on their next click.
   Eight wrong passwords from one IP lock that IP out for 15 minutes.

### API

| Method & path | What it does |
|---|---|
| `POST /api/login`, `POST /api/logout` | Sign in / out |
| `GET /api/me` | Current user ID |
| `GET /api/status` | Piece count, last refresh time, whether a refresh is running |
| `POST /api/refresh` | Start a fresh stock load |
| `GET /api/stock` | Filtered, sorted, paged pieces + totals + filter counts |
| `GET /api/item/:branch/:tag` | One piece with all its (safe) fields |
| `GET /api/image/:size/:tag` | WebP photo (`thumb` or `full`) |

Everything except the login page needs a valid session.

## Run it locally

You need **Node.js 18+** and network access to a JewelDB SQL Server with the two stored procedures.

```bash
npm install
cp .env.example .env        # fill in the SQL Server details
# create a login file (Linux / macOS; on Windows use any htpasswd tool):
htpasswd -c -m users.htpasswd yourname
npm start                   # http://localhost:5180
```

### Settings (`.env`)

| Variable | Meaning |
|---|---|
| `SQL_SERVER`, `SQL_PORT`, `SQL_DATABASE` | Where JewelDB is |
| `SQL_USER`, `SQL_PASSWORD` | A read-only database login |
| `SQL_ENCRYPT`, `SQL_TRUST_CERT` | TLS to the database / accept a self-signed certificate |
| `STOCK_PORT` | Web port (default `5180`; the server listens on 127.0.0.1 only) |
| `REFRESH_MIN` | Minutes between stock reloads (default `30`) |
| `STOCK_ENV_FILE` *(optional)* | Read the database settings from another `.env` file instead |
| `STOCK_USERS_FILE` *(optional)* | Path to the `htpasswd` login file (default `./users.htpasswd`) |

If the database is only reachable from your server, open an SSH tunnel first and point
`SQL_SERVER` / `SQL_PORT` at the local end of the tunnel. `open-stock-site.cmd` (Windows) is a
helper that keeps such a tunnel open and opens the site in the browser.

## Deploy on a Linux server

1. Copy the folder to the server and run `npm install`.
2. Create `.env` (or set `STOCK_ENV_FILE` to an existing one).
3. Create users: `sudo ./set-login.sh <username>` — asks for the password twice, stores an
   `$apr1$` hash, and needs **no restart** (the file is re-read on each request).
4. Start with **PM2**: `./deploy-pm2.sh` (uses `ecosystem.config.cjs`, app name `sunaar-stock-site`,
   port 5180, auto-restart, memory limit 700 MB).
5. Put **nginx** in front: the included `nginx-*.conf` is a reverse-proxy block for a sub-domain
   (forwards real IP / protocol, 120 s timeouts, gzip, `noindex` header). Add HTTPS with
   `certbot --nginx`.

## Files

```
server.mjs             the whole backend: stock loader, photo service, login, API
public/index.html      main page          public/app.js     filters, grid, infinite scroll, detail view
public/login.html      login page         public/login.js   sign-in form
public/styles.css, login.css, brand/      styling and category banner images
ecosystem.config.cjs   PM2 settings       deploy-pm2.sh     start / restart with PM2
set-login.sh           add or change a user in the htpasswd file
nginx-*.conf           nginx reverse-proxy example
open-stock-site.cmd    Windows helper: SSH tunnel + open browser
.env.example           settings template
```

Not in the repository on purpose (`.gitignore`): `.env`, `users.htpasswd`, `cache/`
(created automatically, holds photos and the cookie-signing key — deleting
`cache/.session-secret` signs everyone out) and `node_modules/`.

This site is also kept inside [sunaar-erp](https://github.com/Love972-crypto/sunaar-erp)
under `tools/stock-site/`.
