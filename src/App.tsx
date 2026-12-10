import { useEffect, useState, type FormEvent } from "react";
import BufferReelCreator, { type ProjectSource } from "./BufferReelCreator";
import {
  createProjectRecord,
  deleteProjectRecord,
  listProjects,
  updateProjectRecord,
} from "./projectStorage";
import { suggestClipLength } from "./youtube";
import {
  normalizeProjectTitles,
  PROJECT_SOURCE_NAME_MAX_LENGTH,
  type ProjectRecord,
} from "./projectTypes";

interface AuthStatus {
  googleConfigured: boolean;
  passwordConfigured: boolean;
  authenticated: boolean;
  googleAuthenticated: boolean;
  email: string | null;
}

const PROJECTS_KEY = "still.video-projects.v1";

function readLegacyProjects(): { id: string; name: string; status: ProjectRecord["status"]; updatedAt: number }[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PROJECTS_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is ProjectRecord =>
      typeof item === "object" && item !== null && typeof item.id === "string" &&
      typeof item.name === "string" && (item.status === "in_progress" || item.status === "done") &&
      typeof item.updatedAt === "number",
    );
  } catch {
    return [];
  }
}

function getLocation() {
  const url = new URL(window.location.href);
  return { id: url.searchParams.get("project"), fresh: url.searchParams.get("new") === "1" };
}

function PlayIcon() {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none"><path d="m9 6.75 9 5.25-9 5.25V6.75Z" /></svg>;
}

export default function App() {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [location, setLocation] = useState(getLocation);
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState("");
  const [accessPassword, setAccessPassword] = useState("");
  const [projectError, setProjectError] = useState("");
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [initialProjectSource, setInitialProjectSource] = useState<(ProjectSource & { projectId: string }) | null>(null);

  useEffect(() => {
    let active = true;
    void fetch("/api/auth/status")
      .then(async (response) => {
        const result: unknown = await response.json().catch(() => null);
        if (!response.ok || typeof result !== "object" || result === null
          || !("googleConfigured" in result) || typeof result.googleConfigured !== "boolean"
          || !("passwordConfigured" in result) || typeof result.passwordConfigured !== "boolean"
          || !("authenticated" in result) || typeof result.authenticated !== "boolean"
          || !("googleAuthenticated" in result) || typeof result.googleAuthenticated !== "boolean"
          || !("email" in result) || (result.email !== null && typeof result.email !== "string")) {
          throw new Error("Could not check the sign-in status.");
        }
        return result as AuthStatus;
      })
      .then((result) => {
        if (active) setAuth(result);
      })
      .catch((error: unknown) => {
        if (active) setAuthError(error instanceof Error ? error.message : "Could not reach the sign-in service.");
      })
      .finally(() => {
        if (active) setAuthLoading(false);
      });

    const url = new URL(window.location.href);
    const googleAuth = url.searchParams.get("googleAuth");
    if (googleAuth === "failed") setAuthError("Google sign-in or YouTube authorization failed. Check the authorized account and try again.");
    if (googleAuth) {
      url.searchParams.delete("googleAuth");
      window.history.replaceState({}, "", url);
    }

    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!auth?.authenticated) {
      setProjectsLoaded(false);
      setProjects([]);
      return;
    }
    let active = true;
    setProjectsLoading(true);
    setProjectError("");
    void listProjects()
      .then(async (cloudProjects) => {
        const merged = [...cloudProjects];
        if (active) setProjectsLoaded(true);
        for (const legacy of readLegacyProjects()) {
          if (merged.some((project) => project.fingerprint === legacy.id)) continue;
          const titles = normalizeProjectTitles(legacy.name);
          const project: ProjectRecord = {
            id: crypto.randomUUID(),
            fingerprint: legacy.id,
            name: titles.name,
            status: legacy.status,
            updatedAt: legacy.updatedAt,
            sourceName: legacy.name.slice(0, PROJECT_SOURCE_NAME_MAX_LENGTH),
            sourceSize: 0,
            duration: 0,
            sourceWidth: 0,
            sourceHeight: 0,
            sectionLength: 90,
            caption: titles.caption,
            captionTouched: false,
            hookWords: "",
            scheduleAt: "",
            youtubePrivacy: "private",
            clips: {},
            legacy: true,
          };
          try {
            merged.unshift(await createProjectRecord(project));
          } catch (error) {
            if (active) setProjectError(error instanceof Error ? error.message : "Could not migrate an older project.");
            break;
          }
        }
        if (active) setProjects(merged.sort((a, b) => b.updatedAt - a.updatedAt));
      })
      .catch((error: unknown) => {
        if (active) setProjectError(error instanceof Error ? error.message : "Could not load cloud projects.");
      })
      .finally(() => {
        if (active) setProjectsLoading(false);
      });
    return () => { active = false; };
  }, [auth?.authenticated]);

  useEffect(() => {
    const update = () => setLocation(getLocation());
    window.addEventListener("popstate", update);
    window.addEventListener("still-projects-updated", update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener("still-projects-updated", update);
    };
  }, []);

  function openProject(project: ProjectRecord, source?: ProjectSource) {
    const next = new URL(window.location.href);
    next.searchParams.set("project", project.id);
    next.searchParams.delete("new");
    window.history.pushState({}, "", next);
    setInitialProjectSource(source ? { ...source, projectId: project.id } : null);
    setLocation({ id: project.id, fresh: false });
  }

  function startNewProject() {
    const next = new URL(window.location.href);
    next.searchParams.delete("project");
    next.searchParams.set("new", "1");
    window.history.pushState({}, "", next);
    setInitialProjectSource(null);
    setLocation({ id: null, fresh: true });
  }

  async function createProject(name: string, fingerprint: string, source: ProjectSource) {
    if (!projectsLoaded) {
      throw new Error(projectsLoading
        ? "Wait for cloud projects to finish loading before starting a new project."
        : "Cloud projects could not be loaded. Resolve the storage error before creating a project.");
    }
    const existing = projects.find((project) => project.fingerprint === fingerprint);
    if (existing) {
      if (existing.status === "done" && !existing.legacy) return { duplicate: true as const, project: existing };
      openProject(existing, source);
      return { duplicate: false as const, project: existing };
    }
    const titles = normalizeProjectTitles(name);
    const project: ProjectRecord = {
      id: crypto.randomUUID(),
      fingerprint,
      name: titles.name,
      status: "in_progress",
      updatedAt: Date.now(),
      sourceName: source.file.name.slice(0, PROJECT_SOURCE_NAME_MAX_LENGTH),
      sourceSize: source.file.size,
      duration: source.duration,
      sourceWidth: source.width,
      sourceHeight: source.height,
      sectionLength: suggestClipLength(source.duration),
      caption: titles.caption,
      captionTouched: false,
      hookWords: "",
      scheduleAt: "",
      youtubePrivacy: "private",
      clips: {},
    };
    const saved = await createProjectRecord(project);
    setProjects((current) => [saved, ...current]);
    openProject(saved, source);
    return { duplicate: false as const, project: saved };
  }

  async function markDone(id: string) {
    const updated = await updateProjectRecord(id, { status: "done" });
    setProjects((current) => current.map((project) => project.id === id ? updated : project));
  }

  async function deleteProject(project: ProjectRecord) {
    if (confirmDeleteId !== project.id) {
      setConfirmDeleteId(project.id);
      return;
    }
    try {
      await deleteProjectRecord(project.id);
      setProjects((current) => current.filter((item) => item.id !== project.id));
      setConfirmDeleteId(null);
      if (location.id === project.id) {
        window.history.pushState({}, "", "/");
        setLocation({ id: null, fresh: false });
      }
      setProjectError("");
    } catch (error) {
      setProjectError(error instanceof Error ? error.message : "Could not delete the cloud project.");
    }
  }

  function handleProjectUpdate(updated: ProjectRecord) {
    setProjects((current) => current
      .map((project) => project.id === updated.id ? updated : project)
      .sort((a, b) => b.updatedAt - a.updatedAt));
  }

  async function signOut() {
    setAuthError("");
    try {
      const response = await fetch("/api/auth/logout", { method: "POST" });
      if (!response.ok) throw new Error("Could not sign out.");
      setAuth((current) => current ? {
        ...current,
        authenticated: false,
        googleAuthenticated: false,
        email: null,
      } : current);
      setProjects([]);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not sign out.");
    }
  }

  async function signInWithPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError("");
    try {
      const response = await fetch("/api/auth/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: accessPassword }),
      });
      const result: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message = typeof result === "object" && result !== null
          && "error" in result && typeof result.error === "string"
          ? result.error
          : "Could not sign in.";
        throw new Error(message);
      }
      setAuth((current) => ({
        googleConfigured: current?.googleConfigured ?? false,
        passwordConfigured: current?.passwordConfigured ?? true,
        authenticated: true,
        googleAuthenticated: false,
        email: null,
      }));
      setAccessPassword("");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not sign in.");
    }
  }

  const activeProject = projects.find((project) => project.id === location.id);
  const projectCount = projects.length;

  return (
    <main className="page-shell">
      <header className="topbar">
        <a className="wordmark" href="/" aria-label="Still home" onClick={(event) => { event.preventDefault(); window.history.pushState({}, "", "/"); setLocation({ id: null, fresh: false }); }}>
          <span className="wordmark-icon"><PlayIcon /></span>
          still<span className="wordmark-period">.</span>
        </a>
        <div className="topbar-right">
          <a
            className="topbar-external"
            href="https://vd6s.net/en5/youtube-to-mp4-converter"
            target="_blank"
            rel="noopener noreferrer"
          >
            YTMP4
          </a>
          <span className="topbar-note">VIDEO STUDIO</span>
          {auth?.authenticated && auth.googleConfigured && !auth.googleAuthenticated && (
            <a className="auth-signout" href="/api/auth/start">Connect YouTube</a>
          )}
          {auth?.authenticated && (
            <button type="button" className="auth-signout" onClick={() => void signOut()}>
              Sign out
            </button>
          )}
        </div>
      </header>

      {authLoading ? (
        <section className="auth-card" aria-live="polite"><p>Checking sign-in…</p></section>
      ) : !auth?.authenticated ? (
        <section className="auth-card">
          <p className="eyebrow">PRIVATE VIDEO STUDIO</p>
          <h1>Sign in to your studio</h1>
          <p>Use your app password to access projects and Facebook publishing. Google is optional and only needed for direct YouTube uploads.</p>
          {authError && <p className="auth-error" role="alert">{authError}</p>}
          {auth?.passwordConfigured && (
            <form className="auth-password-form" onSubmit={(event) => void signInWithPassword(event)}>
              <label htmlFor="app-access-password">App password</label>
              <input
                id="app-access-password"
                type="password"
                autoComplete="current-password"
                value={accessPassword}
                onChange={(event) => setAccessPassword(event.target.value)}
                required
              />
              <button className="auth-login" type="submit">Continue</button>
            </form>
          )}
          {auth?.googleConfigured && <a className="auth-login" href="/api/auth/start">Continue with Google for YouTube</a>}
          {!auth?.passwordConfigured && !auth?.googleConfigured && (
            <p className="auth-error" role="alert">Sign-in isn't configured. Set APP_ACCESS_PASSWORD and APP_SESSION_SECRET in the server environment.</p>
          )}
          <a className="auth-privacy-link" href="/privacy.html">Privacy policy</a>
        </section>
      ) : activeProject && location.id ? (
        <section className="project-detail">
          <div className="project-toolbar">
            <button className="project-back" onClick={() => { window.history.pushState({}, "", "/"); setLocation({ id: null, fresh: false }); setInitialProjectSource(null); }}>← Projects</button>
            <button className="project-new-button" onClick={startNewProject}>＋ New project</button>
          </div>
          <div className="project-titlebar">
            <div><p className="eyebrow">VIDEO PROJECT</p><h1>{activeProject.name}</h1></div>
            <span className={`project-status-pill${activeProject.status === "done" ? " is-done" : ""}`}><i />{activeProject.status === "done" ? "Complete" : "In progress"}</span>
          </div>
          <p className="project-storage-note">Generated clips and project details are archived in the configured public R2 bucket. Anyone with a saved clip URL may be able to view it.</p>
          {projectError && <p className="creator-message creator-message-error" role="alert">{projectError}</p>}
          <BufferReelCreator
            key={location.id}
            ownerEmail={auth.googleAuthenticated ? auth.email ?? "" : ""}
            projectId={location.id}
            projectDone={activeProject.status === "done" && !activeProject.legacy}
            savedProject={activeProject}
            initialSource={initialProjectSource?.projectId === location.id ? initialProjectSource : null}
            onCreateProject={createProject}
            onMarkDone={() => markDone(activeProject.id)}
            onProjectUpdate={handleProjectUpdate}
          />
        </section>
      ) : (
        <section className="project-home">
          <div className="project-home-heading">
            <div><p className="eyebrow">STILL VIDEO STUDIO</p><h1>Projects</h1></div>
            <span className="project-count">{projectCount} {projectCount === 1 ? "project" : "projects"}</span>
          </div>
          <BufferReelCreator
            key={location.fresh ? "new-project" : "project-home"}
            ownerEmail={auth.googleAuthenticated ? auth.email ?? "" : ""}
            projectId={null}
            projectDone={false}
            onCreateProject={createProject}
            onMarkDone={() => {}}
            onProjectUpdate={handleProjectUpdate}
          />
          <p className="project-storage-note">Projects and generated clips are saved to the configured public R2 bucket. Anyone with a saved clip URL may be able to view it.</p>
          {projectError && <p className="creator-message creator-message-error" role="alert">{projectError}</p>}
          {projectsLoading && <p className="project-loading" role="status">Loading cloud projects…</p>}
          {projects.length > 0 && <section className="project-list" aria-label="Video projects"><div className="project-list-heading"><h2>Recent</h2><span>{projects.length}</span></div><div className="project-list-grid">{projects.map((project) => {
            const clips = Object.values(project.clips);
            const facebookCount = clips.filter((clip) => clip.bufferDeliveries.length > 0).length;
            const youtubeCount = clips.filter((clip) => clip.youtubeVideoId).length;
            return <article className="project-row" key={project.id}>
            <button className="project-open" onClick={() => openProject(project)}>
              <span className="project-card-icon"><PlayIcon /></span>
              <span className="project-card-copy"><strong>{project.name}</strong><small>{new Date(project.updatedAt).toLocaleDateString()} · {clips.length} archived {clips.length === 1 ? "clip" : "clips"}</small><small className="project-platform-summary">Facebook {facebookCount}/{clips.length} · YouTube {youtubeCount}/{clips.length}</small></span>
              <span className={`project-status-pill${project.status === "done" ? " is-done" : ""}`}><i />{project.status === "done" ? "Done" : "In progress"}</span>
            </button>
            <div className="project-row-actions">
              <button className={`project-delete${confirmDeleteId === project.id ? " is-confirming" : ""}`} onClick={() => deleteProject(project)}>
                {confirmDeleteId === project.id ? "Confirm" : "Delete"}
              </button>
              {confirmDeleteId === project.id && <button className="project-cancel-delete" onClick={() => setConfirmDeleteId(null)}>Cancel</button>}
            </div>
          </article>;
          })}</div></section>}
        </section>
      )}
      {authError && auth?.authenticated && <div className="creator-message creator-message-error auth-notice" role="alert">{authError}</div>}

    </main>
  );
}
