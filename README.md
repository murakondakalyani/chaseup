# ChaseUp

Claude writes the invoice. ChaseUp hosts the payment link, tracks views, and chases payment on a schedule. No AI inside: no AI keys, no AI calls.

## Run locally
    npm install
    npm start          # http://localhost:3000
Test login: demo@chaseup.app / demo1234

## Deploy (Render, free tier works; add a 1 GB disk mounted at /var/data for persistence)
- Build command: `npm install`  Start command: `npm start`
- Env vars: `BASE_URL=https://<your-service>.onrender.com`, `DATA_DIR=/var/data`
- Optional: `RESEND_API_KEY` for real email delivery (an email service, not AI)

## Connect to Claude
1. Log in to the app, copy the connector URL shown at the top (`https://<app>/mcp/<token>`).
2. Claude: Settings, Connectors, Add custom connector, paste the URL.
3. Ask: "Invoice Rahul at Acme for 3 logo designs at ₹8,000 each, due in 10 days."

## MCP tools
create_invoice, list_invoices, update_invoice, mark_paid, send_reminder

## Auto reminders
Hourly job emails the client 2 days before the due date, then 3, 7 and 14 days after, until the invoice is marked paid.
