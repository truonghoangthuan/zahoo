import { handleFetchLinkPreview } from "./core.ts";

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim() ?? "";
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const supabaseUrl = requiredEnv("SUPABASE_URL").replace(/\/+$/, "");
const supabaseAnonKey = requiredEnv("SUPABASE_ANON_KEY");
const allowedOrigin = Deno.env.get("PWA_ALLOWED_ORIGIN")?.trim() || undefined;

Deno.serve(async (req: Request): Promise<Response> => {
  try {
    return await handleFetchLinkPreview(req, {
      allowedOrigin,
      async verifyJwt(token: string): Promise<boolean> {
        const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
          method: "GET",
          headers: {
            apikey: supabaseAnonKey,
            Authorization: `Bearer ${token}`,
          },
        });
        return res.ok;
      },
      async resolveDns(hostname: string): Promise<string[]> {
        const [aResult, aaaaResult] = await Promise.allSettled([
          Deno.resolveDns(hostname, "A"),
          Deno.resolveDns(hostname, "AAAA"),
        ]);
        const ips: string[] = [];
        if (aResult.status === "fulfilled") ips.push(...aResult.value);
        if (aaaaResult.status === "fulfilled") ips.push(...aaaaResult.value);
        return ips;
      },
      fetch: (input, init) => fetch(input, init),
    });
  } catch {
    // Never log requested URLs or JWTs.
    return new Response(JSON.stringify({ error: "internal_error" }), {
      status: 500,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
});
