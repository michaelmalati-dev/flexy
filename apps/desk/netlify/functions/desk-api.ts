import { createDeskFunction } from "../../server/function";

// Built once per warm instance, from the site's environment variables.
const handler = createDeskFunction(process.env);

export default (req: Request) => handler(req);

// Serve /api/* from this function. The pages are static files; the SPA fallback is in netlify.toml.
export const config = { path: "/api/*" };
