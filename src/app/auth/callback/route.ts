import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";

function safeNextPath(value: string | null) {
  return value === "/login?mode=recovery" ? value : "/";
}

export async function GET(request: NextRequest) {
  const requestUrl=new URL(request.url);
  const code=requestUrl.searchParams.get("code");
  const next=safeNextPath(requestUrl.searchParams.get("next"));
  const hasNext=requestUrl.searchParams.has("next");
  // The callback request's origin is the public host that initiated OAuth.
  // Avoid redirecting users to a stale NEXT_PUBLIC_APP_URL from a build env.
  const baseUrl = requestUrl.origin;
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
