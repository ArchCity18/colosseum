export default function Loading() {
  return (
    <main className="app-loading" aria-busy="true" aria-label="Loading Colosseum">
      <div className="app-loading-card">
        <span className="app-loading-mark" aria-hidden="true">◈</span>
        <p className="app-loading-name">Colosseum</p>
        <div className="app-loading-skeleton" aria-hidden="true">
          <span /><span /><span />
        </div>
        <p className="app-loading-note">Loading your workspace…</p>
      </div>
    </main>
  );
}
