import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { Route } from "./config.js";
import type { Incoming } from "./store.js";

// Fixed query and host. Neither message text nor repository names become executable arguments.
const search = "is:pr is:open user-review-requested:@me sort:updated-desc";
const query = `query {
  viewer { login }
  reviews: search(query:"${search}",type:ISSUE,first:10) {
    issueCount nodes { ... on PullRequest { title url isDraft } }
  }
}`;
const result = z
  .object({
    data: z.object({
      viewer: z.object({ login: z.string() }),
      reviews: z.object({
        issueCount: z.number().int().nonnegative(),
        nodes: z
          .array(
            z.object({
              title: z.string(),
              isDraft: z.boolean(),
              url: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/),
            }),
          )
          .max(10),
      }),
    }),
  })
  .refine((v) => v.data.reviews.issueCount === 0 || v.data.reviews.nodes.length > 0);

async function fetchReviews(): Promise<unknown> {
  const { stdout } = await promisify(execFile)(
    "gh",
    ["api", "--hostname", "github.com", "graphql", "-f", "query=" + query],
    { timeout: 7500, maxBuffer: 128 * 1024 },
  );
  return JSON.parse(stdout);
}

export function reviewLogin(route: Route, job: Incoming) {
  const policy = route.workspaceRouting;
  if (
    !policy ||
    policy === true ||
    !policy.reviewLogin ||
    !route.assistant ||
    route.chatType !== "p2p" ||
    route.userIds.length !== 1 ||
    route.userIds[0] !== job.senderId ||
    job.senderType !== "user" ||
    !job.privateReceipt ||
    job.mediaKind ||
    job.routeId !== route.id
  )
    return;
  const text = job.text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/gu, "")
    .replace(/[?。!]+$/u, "");
  if (
    /^(?:\/reviews|(?:请|帮我|请帮我)?(?:查一下|看看|列出)?(?:我(?:现在|目前)?)?(?:有哪些|有什么|还有哪些|还有什么|有多少)?(?:pr(?:需要|等|待)(?:我|我来)?(?:review|评审|审查)|(?:待|需要)(?:我)?(?:review|评审|审查)(?:的)?pr)(?:有哪些|吗|呢)?)$/u.test(
      text,
    )
  )
    return policy.reviewLogin;
}

export async function reviewList(login: string, lookup = fetchReviews) {
  const url = "https://github.com/pulls?q=" + encodeURIComponent(search);
  try {
    const response = await lookup();
    if (response && typeof response === "object" && "errors" in response)
      throw new Error("partial");
    const { viewer, reviews } = result.parse(response).data;
    if (viewer.login.toLowerCase() !== login.toLowerCase())
      return "本机 GitHub 登录账号已变更，未展示评审列表。";
    if (!reviews.issueCount) return "目前没有直接请求你评审的开放 PR。";
    const rows = reviews.nodes.map((pr, i) => {
      const title = Array.from(pr.title.replace(/[\p{C}\p{Z}<>@]/gu, " ").trim());
      return `${i + 1}. ${pr.isDraft ? "[草稿] " : ""}${title.slice(0, 60).join("")}${title.length > 60 ? "…" : ""}\n${pr.url}`;
    });
    return [
      `直接请求你评审的开放 PR 共 ${reviews.issueCount} 个，按最近更新排序。`,
      ...rows,
      "查看全部（不含仅请求团队的 PR）\n" + url,
    ].join("\n\n");
  } catch {
    return "暂时无法读取 GitHub 评审列表，可以直接查看\n" + url;
  }
}
