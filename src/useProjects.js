import { useEffect, useState } from "react";
import { initialState, loadProjects, projectsReducer } from "./projects-api.js";

/* useProjects() — read path for GET /v1/projects.
 *
 * Renders the FALLBACK immediately (never a blank page, nothing to wait
 * for), then replaces it ONLY if and when a valid, non-empty API response
 * arrives. Everything else — no URL configured, timeout, HTTP error,
 * garbage, wrong shape, empty list — keeps the fallback untouched.
 * With no VITE_PROJECTS_API_URL set, no request is made at all. */
export default function useProjects() {
  const [state, setState] = useState(initialState);

  useEffect(() => {
    const url = import.meta.env.VITE_PROJECTS_API_URL;
    if (!url) return; /* no API configured => zero network requests */

    let alive = true;
    loadProjects({ url })
      .then((result) => {
        if (!alive) return;
        setState((prev) => projectsReducer(prev, { type: "loaded", result }));
      })
      .catch(() => {
        /* loadProjects does not reject; if it ever did, the fallback is
           already rendered and stays. */
      });
    return () => {
      alive = false;
    };
  }, []);

  return state;
}
