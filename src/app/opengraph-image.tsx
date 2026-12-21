import { ImageResponse } from "next/og";

export const alt = "Colosseum — Study together. Keep your grades yours.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// Generated in code so the share image ships as source, not a binary asset.
export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          background: "radial-gradient(circle at 50% 18%, #173b26 0%, #0a0f0c 62%)",
          color: "#f2f5f2",
          fontFamily: "Georgia, serif",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 120,
            height: 120,
            borderRadius: 28,
            border: "2px solid rgba(211,162,79,0.65)",
            marginBottom: 36,
          }}
        >
          <svg width="72" height="72" viewBox="0 0 64 64">
            <g fill="none" stroke="#d3a24f" strokeWidth="3">
              <path d="M14 50V30a18 14 0 0 1 36 0v20" />
              <path d="M14 38h36" />
              <path d="M22 50V38a4 5 0 0 1 8 0v12" />
              <path d="M36 50V38a4 5 0 0 1 8 0v12" />
            </g>
            <path d="M10 54h44" stroke="#57a773" strokeWidth="3" strokeLinecap="round" />
          </svg>
        </div>
        <div style={{ fontSize: 92, fontWeight: 700, letterSpacing: -2 }}>Colosseum</div>
        <div
          style={{
            marginTop: 22,
            fontSize: 38,
            fontFamily: "Arial, sans-serif",
            color: "#a8beaf",
          }}
        >
          Study together. Keep your grades yours.
        </div>
        <div
          style={{
            marginTop: 14,
            fontSize: 27,
            fontFamily: "Arial, sans-serif",
            color: "#7d9184",
          }}
        >
          Study groups, flashcards, and private academic tracking
        </div>
      </div>
    ),
    size
  );
}
