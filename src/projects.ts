import { MAX_TITLE_LENGTH, singleLine } from "./note-file.js";

// The owner keeps the list of projects in this file, at the top of the save repo. Vexi's
// writing tools only touch files under notes/, so nothing said to Vexi can change the list.
export const PROJECTS_FILE = "projects.md";
const MAX_PROJECTS = 30;
const MAX_ABOUT_LENGTH = 300;

export interface Project {
  name: string;
  alsoCalled: string[];
  about: string;
}

export type ProjectMatch = { name: string } | { error: string };

/** Speech has no capitals, spaces or punctuation, so "book-club" and "Book Club" are the same name. */
const spoken = (name: string) => name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Returns a message instead when something is wrong, because a half-read list could misroute. */
export function parseProjects(content: string): Project[] | string {
  const projects: Project[] = [];
  let seen = new Set<string>();
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const problem = (detail: string) => `Line ${index + 1} of ${PROJECTS_FILE} ${detail}`;
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      const name = heading[1]!;
      if (name !== singleLine(name) || name.length > MAX_TITLE_LENGTH) return problem("needs a project name of 1 to 100 characters.");
      projects.push({ name, alsoCalled: [], about: "" });
      seen = new Set();
      continue;
    }
    const project = projects.at(-1);
    // Everything above the first project is for people to read.
    if (!project || !line.trim()) continue;
    const field = line.match(/^- (About|Also called): (.+?)\s*$/);
    if (!field) return problem('should be "- About: ..." or "- Also called: ...".');
    if (seen.has(field[1]!)) return problem(`repeats "${field[1]}".`);
    seen.add(field[1]!);
    if (field[1] === "About") {
      project.about = singleLine(field[2]!);
      if (project.about.length > MAX_ABOUT_LENGTH) return problem(`is longer than ${MAX_ABOUT_LENGTH} characters.`);
    } else {
      project.alsoCalled = field[2]!.split(",").map(singleLine).filter(Boolean);
    }
  }
  if (!projects.length) return `${PROJECTS_FILE} has no projects.`;
  if (projects.length > MAX_PROJECTS) return `${PROJECTS_FILE} has more than ${MAX_PROJECTS} projects.`;
  const owners = new Map<string, Project>();
  for (const project of projects) {
    for (const name of [project.name, ...project.alsoCalled]) {
      const key = spoken(name);
      if (!key) return `${PROJECTS_FILE} has a name without letters or numbers under "${project.name}".`;
      const owner = owners.get(key);
      if (owner && owner !== project) return `${PROJECTS_FILE} uses "${name}" for both "${owner.name}" and "${project.name}".`;
      owners.set(key, project);
    }
  }
  return projects;
}

/** Only a listed name counts. Vexi never picks the closest one. */
export function findProject(content: string, wanted: string): ProjectMatch {
  const projects = parseProjects(content);
  if (typeof projects === "string") return { error: `${projects} Nothing was sent. The owner needs to fix the list on GitHub.` };
  const key = spoken(wanted);
  const match = projects.find((project) => [project.name, ...project.alsoCalled].some((name) => spoken(name) === key));
  if (match) return { name: match.name };
  const choices = projects.map(({ name, about }) => about ? `${name} (${about.replace(/\.$/, "")})` : name).join("; ");
  return { error: `No project on the list has that name, so nothing was sent. Ask the owner which one they mean: ${choices}.` };
}
