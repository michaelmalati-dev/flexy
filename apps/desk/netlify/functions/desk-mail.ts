// Sends Desk's queued emails every five minutes (decision 35), through Resend.
// Needs DESK_DATABASE_URL and DESK_ORG_ID like the API, plus
// DESK_RESEND_API_KEY and DESK_MAIL_FROM. Without them it does nothing and the
// emails wait in the outbox; partners and owners see them on the Outbox screen.

import { DeskOutbox } from "@flexy/desk";
import { createDeskPool } from "../../server/pool";

export default async () => {
  const url = process.env.DESK_DATABASE_URL, orgId = process.env.DESK_ORG_ID;
  if (!url || !orgId) return new Response("Taper Desk isn't set up on this site yet.", { status: 200 });
  const pool = createDeskPool({ connectionString: url, max: 1 });
  try {
    const result = await DeskOutbox.fromEnv(pool, orgId).send();
    console.log(`desk-mail: ${JSON.stringify(result)}`);
    return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
  } finally {
    await pool.end();
  }
};

export const config = { schedule: "*/5 * * * *" };
