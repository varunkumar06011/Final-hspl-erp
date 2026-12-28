# Connector for Claude and ChatGPT (MCP)

Lets Claude or ChatGPT read and change the ERP as the signed-in person. It is **off** until switched on.

## Switch it on (backend service variables)

| Variable | Needed | Meaning |
| --- | --- | --- |
| `MCP_ENABLED` | yes | `true` switches the connector on. |
| `JWT_SECRET` | yes | Must already be set to a private value; the connector stays off on the built-in fallback. |
| `MCP_ALLOWED_PHONES` | no | Comma-separated mobile numbers that may connect. Without it, admins and the Project Head may. |
| `MCP_READ_ONLY` | no | `true` removes every write tool. |
| `MCP_PUBLIC_URL` | no | The backend's public address. On Railway it is taken from `RAILWAY_PUBLIC_DOMAIN`. |
| `MCP_EXTRA_REDIRECT_HOSTS` | no | Other hosts a sign-in may return to, besides Claude, ChatGPT and this computer. |

Then add `https://<backend address>/mcp` as a custom connector in Claude or ChatGPT.

## Signing in

The sign-in page asks for the project, mobile number and login PIN, and is checked by the app's own
`/api/auth/pin-login`, including its lockout. Changes are allowed only if the box for them is ticked.
Changing your PIN ends every connection; so does deactivating the account.

## Tools

`who_am_i`, `list_actions`, `describe_action`, `erp_read`, `query_data`, `erp_change`.
Every call goes through the app's own `/api` routes, so permissions, project scoping, module switches,
validation, approvals and audit apply. Changes are also logged as `MCP_CONNECTOR` in the audit log.

## Kept in the app

- Sign-in, PINs, document unlocking and signatures.
- Creating or editing users, roles and module access.
- Your own profile phone number, and bank account numbers (shown masked, never written).
- The in-app assistant and the Task Hub integration.

## Limits

- Files go up to 10 MB per call. PDF downloads come back as text (first 20 pages); scanned pages do not.
- Used sign-in tickets are remembered in memory, so detecting a replayed refresh token resets on restart.
  Changing the PIN always cuts access.
