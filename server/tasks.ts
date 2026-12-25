import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Route } from "./config.js";

export type TaskPolicy = NonNullable<Route["tasks"]>;
export type TaskProject = TaskPolicy["projects"][number];
export interface TaskTarget {
  project: TaskProject;
  pr: number | null;
}

async function githubTitle(repository: string, number: string): Promise<string> {
  // GitHub's issues endpoint returns titles for both issues and pull requests.
  const { stdout } = await promisify(execFile)(
    "gh",
    ["api", "--hostname", "github.com", `repos/${repository}/issues/${number}`, "--jq", ".title"],
    { timeout: 3000, maxBuffer: 64 * 1024 },
  );
  return stdout.trim().replace(/^\[(?:bug|feature|enhancement)\]\s*/i, "");
}

export async function taskTitle(
  text: string,
  target: TaskTarget,
  lookup = githubTitle,
): Promise<string> {
  const links = [
    ...text.matchAll(/https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)\b/gi),
  ];
  const first = links[0];
  const single = first && links.every((link) => link[0].toLowerCase() === first[0].toLowerCase());
  let subject = text.replace(
    /https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/(\d+)\b/gi,
    (_, kind, number) => (kind.toLowerCase() === "pull" ? "PR #" + number : "#" + number),
  );
  let suffix = "";
  if (single && first[1]!.toLowerCase() === target.project.repository.toLowerCase()) {
    const number = first[3]!;
    suffix = first[2]!.toLowerCase() === "pull" ? "PR #" + number : "#" + number;
    subject = subject.replace(suffix, "");
    try {
      subject = (await lookup(target.project.repository, number)) || subject;
    } catch {
      // A missing gh login or unavailable GitHub API must not block workspace creation.
    }
  } else if (target.pr && !links.length) {
    suffix = "PR #" + target.pr;
  }
  const words = [...subject.replace(/\s+/g, " ").trim()];
  const short = words.length > 48 ? words.slice(0, 47).join("") + "…" : words.join("");
  return [short, suffix].filter(Boolean).join(" ") || "飞书任务";
}

function commonProject(
  policy: TaskPolicy,
  matches: TaskProject[],
  crossRepo: boolean,
): TaskProject | undefined {
  const roots = new Set(matches.map((p) => p.coordinationProject ?? p.name));
  if (roots.size !== 1) return undefined;
  const components = matches.filter((p) => p.coordinationProject);
  if (!crossRepo && components.length === 1) return components[0];
  return policy.projects.find((p) => roots.has(p.name));
}

function mentionsName(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![a-z0-9_-])" + escaped + "(?![a-z0-9_-])", "i").test(text);
}

export function selectTarget(
  policy: TaskPolicy,
  text: string,
  allowDefault: boolean,
): TaskTarget | undefined {
  const links = [
    ...text.matchAll(/https?:\/\/github\.com\/([a-z\d_.-]+\/[a-z\d_.-]+)\/pull\/(\d+)(?![\w-])/gi),
  ];
  if (links.length) {
    const projects = new Set<TaskProject>();
    const changes = new Set<string>();
    for (const [, slug, number] of links) {
      const project = policy.projects.find(
        (p) => p.repository.toLowerCase() === slug!.toLowerCase(),
      );
      const pr = Number(number);
      if (!project || !Number.isSafeInteger(pr) || pr < 1) return undefined;
      projects.add(project);
      changes.add(project.projectId + "#" + pr);
    }
    if (changes.size === 1) return { project: [...projects][0]!, pr: Number(links[0]![2]) };
    const project = commonProject(policy, [...projects], projects.size > 1);
    return project ? { project, pr: null } : undefined;
  }

  // Consume recognized owner/repo references first. An owner may also be another project's name.
  const matches = new Set<TaskProject>();
  const rest = text.replace(
    /(?:https?:\/\/github\.com\/)?([a-z\d_.-]+\/[a-z\d_.-]+)/gi,
    (reference, slug: string) => {
      const project = policy.projects.find(
        (p) => p.repository.toLowerCase() === slug.toLowerCase(),
      );
      if (!project) return reference;
      matches.add(project);
      return " ";
    },
  );
  for (const project of policy.projects) {
    const names = [project.name, project.repository.split("/")[1]!, ...(project.aliases ?? [])];
    if (names.some((name) => mentionsName(rest, name))) matches.add(project);
  }
  const crossRepo = /跨仓|多仓|cross[- ]repo/i.test(text);
  const project = matches.size
    ? commonProject(policy, [...matches], crossRepo)
    : allowDefault
      ? policy.projects.find((p) => p.name === policy.defaultProject)
      : undefined;
  return project ? { project, pr: null } : undefined;
}
