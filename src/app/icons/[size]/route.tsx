import { ImageResponse } from "next/og";

/**
 * PWA icons generated in code from the Colosseum arch mark (same paths as
 * /icon.svg), so the manifest's 192/512 PNGs ship as source, not binaries.
 * Only the three manifest sizes exist; anything else is a 404.
 */
const SIZES: Record<string, { px: number; maskable: boolean }> = {
  "192": { px: 192, maskable: false },
  "512": { px: 512, maskable: false },
  "512-maskable": { px: 512, maskable: true },
};

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ size: string }> },
) {
  const { size } = await params;
  const spec = SIZES[size];
  if (!spec) return new Response("Not found", { status: 404 });
  const { px, maskable } = spec;
  // Maskable icons keep the mark inside the central safe zone.
  const mark = Math.round(px * (maskable ? 0.58 : 0.78));
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#0a0f0c",
        }}
      >
        <svg width={mark} height={mark} viewBox="0 0 64 64">
          <g fill="none" stroke="#d3a24f" strokeWidth="3">
            <path d="M14 50V30a18 14 0 0 1 36 0v20" />
            <path d="M14 38h36" />
            <path d="M22 50V38a4 5 0 0 1 8 0v12" />
            <path d="M36 50V38a4 5 0 0 1 8 0v12" />
          </g>
          <path d="M10 54h44" stroke="#57a773" strokeWidth="3" strokeLinecap="round" />
        </svg>
      </div>
    ),
    {
      width: px,
      height: px,
      headers: { "Cache-Control": "public, max-age=31536000, immutable" },
    },
  );
}
