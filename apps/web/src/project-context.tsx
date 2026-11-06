import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, type Project } from "./api";
import { useResource } from "./hooks";
import { readPref, writePref } from "./storage";

const PROJECT_KEY = "test-bench-project";

interface ProjectContextValue {
  projects: Project[] | undefined;
  /** The project every page shows; null until one exists. */
  projectId: string | null;
  choose: (id: string) => void;
  loading: boolean;
  /** The project list failed to load and there is no earlier list to show. */
  error: unknown;
  reload: () => void;
}

const ProjectContext = createContext<ProjectContextValue | null>(null);

/** One project for the whole app, picked in the top bar; only its ID is remembered in this browser. */
export function ProjectProvider({ children }: { children: ReactNode }) {
  const projects = useResource(api.projects, "projects");
  const [chosen, setChosen] = useState<string | null>(() => readPref(PROJECT_KEY));
  const list = projects.data;
  const projectId = list?.some((project) => project.id === chosen) ? chosen : (list?.[0]?.id ?? null);
  // Projects can be added or removed on the Projects page; re-read the list on every route change.
  useEffect(() => {
    addEventListener("hashchange", projects.reload);
    return () => removeEventListener("hashchange", projects.reload);
  }, [projects.reload]);
  const choose = (id: string) => {
    writePref(PROJECT_KEY, id);
    setChosen(id);
  };
  return (
    <ProjectContext.Provider value={{ projects: list, projectId, choose, loading: projects.loading, error: list ? undefined : projects.error, reload: projects.reload }}>
      {children}
    </ProjectContext.Provider>
  );
}

export function useProject() {
  const value = useContext(ProjectContext);
  if (!value) throw new Error("useProject outside ProjectProvider");
  return value;
}
