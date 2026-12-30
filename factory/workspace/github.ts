// Translate GitHub's branch, check and review signals into the delivery contract.
import type { DeliveryTarget } from "../core/config.ts";
import type { PullRequest, Remote } from "../core/delivery.ts";
import { type GitHubRequest, githubAPI } from "./github-api.ts";
import { transfer } from "./remote.ts";

const query = `query Delivery($owner:String!, $name:String!, $base:String!, $branch:String!, $head:String!) {
	viewer { login }
	repository(owner:$owner,name:$name) {
		nameWithOwner viewerPermission mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
		base:ref(qualifiedName:$base) { target { oid } }
		head:ref(qualifiedName:$head) { target { oid } }
		pullRequests(headRefName:$branch,states:[OPEN,CLOSED,MERGED],first:2,orderBy:{field:CREATED_AT,direction:DESC}) {
			nodes {
				number state isDraft isInMergeQueue mergeable mergeStateStatus reviewDecision
				headRefOid headRefName baseRefName baseRefOid headRepository { nameWithOwner }
				author { login } mergeCommit { oid }
				reviewRequests(first:1) { totalCount }
				latestOpinionatedReviews(first:100) { pageInfo { hasNextPage } nodes { state } }
				reviewThreads(first:100) { pageInfo { hasNextPage } nodes { isResolved } }
				commits(last:1) { nodes { commit { oid statusCheckRollup { state } } } }
			}
		}
	}
}`;

type Page<T> = { pageInfo: { hasNextPage: boolean }; nodes: T[] };
interface GitHubPR {
	number: number;
	state: string;
	headRefOid: string;
	headRefName: string;
	baseRefName: string;
	baseRefOid: string;
	headRepository: { nameWithOwner: string };
	author: { login: string };
	mergeCommit?: { oid: string };
	isDraft: boolean;
	isInMergeQueue: boolean;
	mergeable: string;
	mergeStateStatus: string;
	reviewDecision: string | null;
	reviewRequests: { totalCount: number };
	latestOpinionatedReviews: Page<{ state: string }>;
	reviewThreads: Page<{ isResolved: boolean }>;
	commits: { nodes: { commit: { oid: string; statusCheckRollup: { state: string } | null } }[] };
}
interface Repository {
	nameWithOwner: string;
	viewerPermission: string;
	mergeCommitAllowed: boolean;
	squashMergeAllowed: boolean;
	rebaseMergeAllowed: boolean;
	base: { target: { oid: string } };
	head: { target: { oid: string } } | null;
	pullRequests: { nodes: GitHubPR[] };
}

function oid(value: string) {
	if (!/^[a-f0-9]{40}$/.test(value)) throw new Error("Missing GitHub commit identity.");
	return value;
}

function readiness(pr: GitHubPR): Omit<PullRequest, "number" | "head"> {
	const blocked = (reason: string) => ({ state: "blocked" as const, reason });
	const waiting = (reason: string) => ({ state: "waiting" as const, reason });
	if (pr.state === "MERGED") return { state: "merged", mergeCommit: oid(pr.mergeCommit?.oid ?? "") };
	if (pr.state === "CLOSED") return { state: "closed" };
	if (pr.state !== "OPEN" || pr.isDraft !== false) return blocked("The PR is a draft or unavailable.");
	if (pr.isInMergeQueue !== false) return blocked("The repository merge queue owns this PR.");
	if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY")
		return blocked("Resolve merge conflicts and verify again.");
	const threads = pr.reviewThreads,
		reviews = pr.latestOpinionatedReviews;
	if (!threads || !reviews || threads.pageInfo.hasNextPage !== false || reviews.pageInfo.hasNextPage !== false)
		return blocked("Cannot verify all PR reviews.");
	if (threads.nodes.some((t) => t.isResolved !== true)) return blocked("Resolve open review threads before merging.");
	if (pr.reviewDecision === "CHANGES_REQUESTED" || reviews.nodes.some((r) => r.state === "CHANGES_REQUESTED"))
		return blocked("A reviewer requested changes.");
	const commit = pr.commits.nodes[0]?.commit;
	if (commit?.oid !== pr.headRefOid) return waiting("Waiting for checks on the verified revision.");
	if (commit.statusCheckRollup !== null) {
		const state = commit.statusCheckRollup?.state;
		if (state === "FAILURE" || state === "ERROR") return blocked("A GitHub check failed. Inspect the PR checks.");
		if (state !== "SUCCESS") return waiting("Waiting for GitHub checks.");
	}
	if (pr.reviewRequests?.totalCount !== 0 || (pr.reviewDecision !== null && pr.reviewDecision !== "APPROVED"))
		return waiting("Waiting for requested reviews or required approval.");
	if (pr.mergeable !== "MERGEABLE" || pr.mergeStateStatus !== "CLEAN")
		return waiting("Waiting for GitHub mergeability and branch protections.");
	return { state: "ready" };
}

export function pullRequests(
	target: DeliveryTarget,
	branch: string,
	api: GitHubRequest,
	git: Awaited<ReturnType<typeof transfer>>,
): Remote {
	const { repository, base } = target;
	const [owner, name] = repository.split("/");
	const variables = { owner, name, base: `refs/heads/${base}`, branch, head: `refs/heads/${branch}` };
	const pulls = `repos/${repository}/pulls`;
	let method: string | undefined;
	return {
		async read() {
			const result = (await api("graphql", { query, variables })) as {
				errors?: unknown[];
				data?: { repository: Repository; viewer: { login: string } };
			};
			const repo = result.data?.repository;
			if (
				result.errors?.length ||
				!repo ||
				repo.nameWithOwner.toLowerCase() !== repository.toLowerCase() ||
				!["ADMIN", "MAINTAIN", "WRITE"].includes(repo.viewerPermission)
			)
				throw new Error("Cannot verify GitHub identity and repository write access.");
			const baseOid = oid(repo.base?.target.oid);
			const head = repo.head === null ? undefined : oid(repo.head.target.oid);
			const matches = repo.pullRequests.nodes;
			if (matches.length > 1) throw new Error("Multiple PRs match this branch. Inspect before continuing.");
			const pr = matches[0];
			method = repo.mergeCommitAllowed
				? "merge"
				: repo.squashMergeAllowed
					? "squash"
					: repo.rebaseMergeAllowed
						? "rebase"
						: undefined;
			if (!pr) return { base: baseOid, head };
			if (
				!Number.isSafeInteger(pr.number) ||
				pr.number < 1 ||
				pr.headRepository?.nameWithOwner !== repo.nameWithOwner ||
				!pr.author?.login ||
				pr.author.login !== result.data?.viewer.login ||
				pr.headRefName !== branch ||
				pr.baseRefName !== base ||
				(pr.state === "OPEN" && pr.baseRefOid !== baseOid)
			)
				throw new Error("PR owner, repository, branch or base changed. Inspect before continuing.");
			return { base: baseOid, head, pr: { number: pr.number, head: oid(pr.headRefOid), ...readiness(pr) } };
		},
		fetchBase: () => git.fetch(base),
		push: (commit) => git.push(branch, commit),
		async create(title, body) {
			const result = (await api(pulls, { title, body, head: branch, base })) as { number: number };
			if (!Number.isSafeInteger(result.number) || result.number < 1)
				throw new Error("PR creation was not confirmed.");
			return result.number;
		},
		async merge(number, sha) {
			if (!method) throw new Error("No merge method is available.");
			const result = (await api(`${pulls}/${number}/merge`, { sha, merge_method: method }, "PUT")) as {
				merged: boolean;
				sha: string;
			};
			if (result.merged !== true) throw new Error("GitHub did not confirm a merge. Inspect the PR.");
			return oid(result.sha);
		},
	};
}

export async function github(root: string, target: DeliveryTarget, branch: string, signal?: AbortSignal) {
	return pullRequests(target, branch, githubAPI(signal), await transfer(root, target.repository, signal));
}
