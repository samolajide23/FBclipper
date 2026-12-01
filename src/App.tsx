import BufferReelCreator from "./BufferReelCreator";

function PlayIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none">
      <path d="m9 6.75 9 5.25-9 5.25V6.75Z" />
    </svg>
  );
}

export default function App() {
  return (
    <main className="page-shell">
      <header className="topbar">
        <a className="wordmark" href="/" aria-label="Still home">
          <span className="wordmark-icon">
            <PlayIcon />
          </span>
          still<span className="wordmark-period">.</span>
        </a>
        <span className="topbar-note">
          <span className="status-dot" aria-hidden="true" />
          Video to Facebook Reels
        </span>
      </header>

      <BufferReelCreator />

      <footer className="footer">
        <span>Clips are cut in your browser.</span>
        <span className="footer-divider" />
        <span>Posts are scheduled through Buffer.</span>
      </footer>
    </main>
  );
}

