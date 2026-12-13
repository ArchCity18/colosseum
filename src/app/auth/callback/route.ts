import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";

function safeNextPath(value: string | null) {
  return value === "/login?mode=recovery" ? value : "/";
}

const PRODUCTION_APP_ORIGIN = "https://colosseum-mrle.onrender.com";

function isLocalHostname(hostname: string) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname.endsWith(".localhost");
}

export async function GET(request: NextRequest) {
  const requestUrl=new URL(request.url);
  const code=requestUrl.searchParams.get("code");
  const next=safeNextPath(requestUrl.searchParams.get("next"));
  const hasNext=requestUrl.searchParams.has("next");
  const configuredAppUrl = process.env.NEXT_PUBLIC_APP_URL?.trim();
  let baseUrl = PRODUCTION_APP_ORIGIN;
  if (configuredAppUrl) {
    try {
      const parsedAppUrl = new URL(configuredAppUrl);
      if (parsedAppUrl.protocol === "https:" && !isLocalHostname(parsedAppUrl.hostname)) {
        baseUrl = parsedAppUrl.origin;
      }
    } catch {
      // Ignore malformed or local deployment values and use the public Render URL.
    }
  } else if (process.env.NODE_ENV !== "production" && isLocalHostname(requestUrl.hostname)) {
    baseUrl = requestUrl.origin;
  } else if (requestUrl.protocol === "https:" && !isLocalHostname(requestUrl.hostname)) {
    baseUrl = requestUrl.origin;
  }
  const cookieStore=await cookies();
  const projectUrl=process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey=process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if(!code||!projectUrl||!anonKey) return NextResponse.redirect(new URL("/login?error=callback",baseUrl));

  const supabase=createServerClient(projectUrl,anonKey,{
    cookies:{
      getAll:()=>cookieStore.getAll(),
      setAll:(values)=>values.forEach(({name,value,options})=>cookieStore.set(name,value,options)),
    },
  });
  const {error}=await supabase.auth.exchangeCodeForSession(code);
  if(error) return NextResponse.redirect(new URL("/login?error=callback",baseUrl));

  const destination=next==="/"?(hasNext?"/":"/login?verified=1"):next;
  return NextResponse.redirect(new URL(destination,baseUrl));
}
