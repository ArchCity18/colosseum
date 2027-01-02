// Env-gated Turnstile CAPTCHA for Supabase Auth. Off unless a site key is
// configured; when on, auth calls must carry a fresh token (fail closed in
// the form, and Supabase itself rejects tokenless calls once enabled there).
export function captchaSiteKey(env: Record<string,string|undefined>=process.env): string|null {
  const k=(env.NEXT_PUBLIC_TURNSTILE_SITE_KEY??"").trim(); return k?k:null;
}
export function captchaRequired(mode:string, key:string|null): boolean {
  return Boolean(key) && ["signin","signup","reset"].includes(mode);
}
export function captchaGate(mode:string,key:string|null,token:string|null): {ok:true}|{ok:false,message:string} {
  if(!captchaRequired(mode,key)) return {ok:true};
  if(token&&token.trim()) return {ok:true};
  return {ok:false,message:"Complete the security check below, then try again."};
}
