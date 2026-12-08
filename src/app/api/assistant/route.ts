import { GoogleGenAI } from "@google/genai";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const messageSchema = z.object({
  role: z.enum(["user", "model"]),
  content: z.string().trim().min(1).max(3000),
});

const requestSchema = z.object({
  messages: z.array(messageSchema).min(1).max(12),
});

export async function POST(request: NextRequest) {
  const origin = request.headers.get("origin");
  if (!origin || origin !== request.nextUrl.origin) {
    return NextResponse.json({ error: "This request couldn’t be verified. Refresh and try again." }, { status: 403 });
  }

  const supabase = await createClient();
  if (!supabase) return NextResponse.json({ error: "Sign-in service is not configured." }, { status: 503 });

  const { data, error: authError } = await supabase.auth.getUser();
  if (authError || !data.user) {
    return NextResponse.json({ error: "Please sign in again to use the study assistant." }, { status: 401 });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "The study assistant is not configured yet." }, { status: 503 });

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "The message wasn’t readable. Please try again." }, { status: 400 });
  }

  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ error: "Send up to 12 short messages, each under 3,000 characters." }, { status: 400 });

  const messages = parsed.data.messages;
  if (messages.at(-1)?.role !== "user" || messages.filter((item) => item.role === "user").length < messages.filter((item) => item.role === "model").length || messages.reduce((sum, item) => sum + item.content.length, 0) > 12000) {
    return NextResponse.json({ error: "Please send a new question with a shorter conversation." }, { status: 400 });
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const interaction = await ai.interactions.create({
      model: "gemini-3.8-flash",
      store: false,
      system_instruction: "You are Colosseum’s study tutor. Help the student understand and practice academic ideas with clear, age-appropriate explanations. Break difficult topics into steps, ask guiding questions when useful, and encourage the student to do their own work. Be supportive and respectful. Do not claim to have seen course files, grades, or school records unless they are included in the current conversation. If unsure, say so.",
      input: messages.map((message) => ({
        type: message.role === "user" ? "user_input" as const : "model_output" as const,
        content: [{ type: "text" as const, text: message.content }],
      })),
    });
    const answer = interaction.output_text?.trim();
    if (!answer) return NextResponse.json({ error: "I couldn’t make a useful reply this time. Try asking in a different way." }, { status: 502 });
    return NextResponse.json({ answer }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("Study assistant request failed", error instanceof Error ? error.name : "UnknownError");
    return NextResponse.json({ error: "The study assistant couldn’t reply right now. Please try again in a moment." }, { status: 502 });
  }
}
