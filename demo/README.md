# Nova Store — keynote demo prop

A self-contained, dependency-free static storefront used to demo the **Smart
Fields** UI Modifications app.

## What it does

1. Add a few products to the cart.
2. Click **Checkout**.
3. After a short "processing" pause it renders a realistic **Node.js stack
   trace** for a payment-gateway timeout.
4. Copy that trace into a Jira issue's **Description** field (Project Nova →
   Bug) and watch Smart Fields triage it.

## Running it

No build, no server, no dependencies. Just open the file:

```bash
open demo/index.html        # macOS
```

(or double-click `demo/index.html` in Finder / drag it into a browser tab).

## What the trace is designed to trigger

The stack trace is crafted so the LLM resolves to these Nova field values:

| Field            | Expected value      | Signal in the trace                                  |
|------------------|---------------------|------------------------------------------------------|
| Priority         | Critical            | Gateway timeout blocking checkout / revenue          |
| Service          | Payments            | `context.service: 'payments'`, package path          |
| Sub-system       | Payment Gateway     | `PaymentGatewayClient`, `context.subsystem`          |
| Team             | Payments Platform   | `context.team: 'payments-platform'`                  |
| Affects version  | 2.4.1               | `nova-payments-service@2.4.1`, `context.build`       |

Each checkout click randomises the timestamp, request id, and transaction id so
it looks live on stage.
