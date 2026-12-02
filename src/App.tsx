import { useEffect, useState } from "react";
import BufferReelCreator, { type ProjectSource } from "./BufferReelCreator";

interface ProjectRecord {
  id: string;
  name: string;
  status: "in_progress" | "done";
  updatedAt: number;
}

const PROJECTS_KEY = "still.video-projects.v1";

function readProjects(): ProjectRecord[] {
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

function writeProjects(projects: ProjectRecord[]) {
  localStorage.setItem(PROJECTS_KEY, JSON.stringify(projects));
}

function getLocation() {
  const url = new URL(window.location.href);
  return { id: url.searchParams.get("project"), fresh: url.searchParams.get("new") === "1" };
}

function PlayIcon() {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none"><path d="m9 6.75 9 5.25-9 5.25V6.75Z" /></svg>;
}

export default function App() {
  const [projects, setProjects] = useState<ProjectRecord[]>(readProjects);
  const [location, setLocation] = useState(getLocation);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [initialProjectSource, setInitialProjectSource] = useState<(ProjectSource & { projectId: string }) | null>(null);

  useEffect(() => {
    const update = () => { setLocation(getLocation()); setProjects(readProjects()); };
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

  function createProject(name: string, fingerprint: string, source: ProjectSource) {
    const existing = projects.find((project) => project.id === fingerprint);
    if (existing) {
      if (existing.status === "done") return { duplicate: true as const, project: existing };
      openProject(existing, source);
      return { duplicate: false as const, project: existing };
    }
    const project = { id: fingerprint, name, status: "in_progress" as const, updatedAt: Date.now() };
    const updated = [project, ...projects];
    writeProjects(updated);
    setProjects(updated);
    openProject(project, source);
    return { duplicate: false as const, project };
  }

  function markDone(id: string) {
    const updated = projects.map((project) => project.id === id ? { ...project, status: "done" as const, updatedAt: Date.now() } : project);
    writeProjects(updated);
    setProjects(updated);
  }

  function deleteProject(project: ProjectRecord) {
    if (confirmDeleteId !== project.id) {
      setConfirmDeleteId(project.id);
      return;
    }
    const updated = projects.filter((item) => item.id !== project.id);
    writeProjects(updated);
    setProjects(updated);
    setConfirmDeleteId(null);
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
            href="https://yt-mp4.net"
            target="_blank"
            rel="noopener noreferrer"
          >
            YTMP4
          </a>
          <span className="topbar-note">VIDEO STUDIO</span>
        </div>
      </header>

      {activeProject && location.id ? (
        <section className="project-detail">
          <div className="project-toolbar">
            <button className="project-back" onClick={() => { window.history.pushState({}, "", "/"); setLocation({ id: null, fresh: false }); setInitialProjectSource(null); }}>← Projects</button>
            <button className="project-new-button" onClick={startNewProject}>＋ New project</button>
          </div>
          <div className="project-titlebar">
            <div><p className="eyebrow">VIDEO PROJECT</p><h1>{activeProject.name}</h1></div>
            <span className={`project-status-pill${activeProject.status === "done" ? " is-done" : ""}`}><i />{activeProject.status === "done" ? "Complete" : "In progress"}</span>
          </div>
          <BufferReelCreator
            key={location.id}
            projectId={location.id}
            projectDone={activeProject.status === "done"}
            initialSource={initialProjectSource?.projectId === location.id ? initialProjectSource : null}
            onCreateProject={createProject}
            onMarkDone={() => markDone(activeProject.id)}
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
            projectId={null}
            projectDone={false}
            onCreateProject={createProject}
            onMarkDone={() => {}}
          />
          {projects.length > 0 && <section className="project-list" aria-label="Video projects"><div className="project-list-heading"><h2>Recent</h2><span>{projects.length}</span></div><div className="project-list-grid">{projects.map((project) => <article className="project-row" key={project.id}>
            <button className="project-open" onClick={() => openProject(project)}>
              <span className="project-card-icon"><PlayIcon /></span>
              <span className="project-card-copy"><strong>{project.name}</strong><small>{new Date(project.updatedAt).toLocaleDateString()}</small></span>
              <span className={`project-status-pill${project.status === "done" ? " is-done" : ""}`}><i />{project.status === "done" ? "Done" : "In progress"}</span>
            </button>
            <div className="project-row-actions">
              <button className={`project-delete${confirmDeleteId === project.id ? " is-confirming" : ""}`} onClick={() => deleteProject(project)}>
                {confirmDeleteId === project.id ? "Confirm" : "Delete"}
              </button>
              {confirmDeleteId === project.id && <button className="project-cancel-delete" onClick={() => setConfirmDeleteId(null)}>Cancel</button>}
            </div>
          </article>)}</div></section>}
        </section>
      )}

    </main>
  );
}
