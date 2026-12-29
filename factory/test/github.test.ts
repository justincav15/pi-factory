// Simulate GitHub's API without credentials and exercise Git destination checks against a temporary repository.
import assert from "node:assert/strict";
import { test } from "node:test";
import { git } from "../workspace/git.ts";
import { pullRequests } from "../workspace/github.ts";
import { githubRepository, projectOrigin, transfer } from "../workspace/remote.ts";
import { fixture } from "./fixture.ts";

const target = { repository: "team/project", base: "main", mode: "merge" as const };
const branch = "factory/documentation-01234567";
const sha = "a".repeat(40),
	base = "b".repeat(40);

function sample() {
	const pr = {
		number: 12,
		state: "OPEN",
		isDraft: false,
		isInMergeQueue: false,
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		reviewDecision: "APPROVED",
		headRefName: branch,
		headRefOid: sha,
		headRepository: { nameWithOwner: target.repository },
		baseRefName: "main",
		baseRefOid: base,
		author: { login: "owner" },
		reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
		latestOpinionatedReviews: { pageInfo: { hasNextPage: false }, nodes: [] },
		reviewRequests: { totalCount: 0 },
		commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: { state: "SUCCESS" } } }] },
	};
	const repo = {
		nameWithOwner: target.repository,
		viewerPermission: "WRITE",
		mergeCommitAllowed: true,
		base: { target: { oid: base } },
		head: { target: { oid: sha } },
		pullRequests: { nodes: [pr] },
	};
	const result = { data: { viewer: { login: "owner" }, repository: repo } };
	const calls: { path: string; data: object; method?: string }[] = [];
	const api = pullRequests(
		target,
		branch,
		async (path, data, method) => {
			calls.push({ path, data, method });
			if (path === "graphql") return result;
			if (method === "PUT") return { merged: true, sha: base };
			return { number: 12 };
		},
		{ push: async () => {}, fetch: async () => {} },
	);
	return { repo, pr, api, calls, result };
}

test("GitHub publishes to the bound branch and sends the exact head when merging", async () => {
	const { api, calls, pr } = sample();
	const view = await api.read();
	assert.equal(view.pr?.state, "ready");
	assert.deepEqual((calls[0].data as { variables: object }).variables, {
		owner: "team",
		name: "project",
		base: "refs/heads/main",
		head: "refs/heads/" + branch,
		branch,
	});
	assert.equal(await api.create("Change", "Verified"), 12);
	assert.deepEqual(calls[1].data, { title: "Change", body: "Verified", base: "main", head: branch });
	assert.equal(await api.merge(pr.number, sha), base);
	assert.deepEqual(calls[2], {
		path: "repos/team/project/pulls/12/merge",
		data: { sha, merge_method: "merge" },
		method: "PUT",
	});
});

test("drafts, missing checks, reviews, conflicts and merge queues never give a false green light", async () => {
	for (const patch of [
		{ isDraft: true },
		{ state: "CLOSED" },
		{ isInMergeQueue: true },
		{ mergeable: "UNKNOWN" },
		{ mergeable: "CONFLICTING" },
		{ mergeStateStatus: "BLOCKED" },
		{ reviewDecision: "CHANGES_REQUESTED" },
		{ reviewDecision: "REVIEW_REQUIRED" },
		{ reviewRequests: { totalCount: 1 } },
		{ reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: false }] } },
		{ reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } },
		{ latestOpinionatedReviews: { pageInfo: { hasNextPage: false }, nodes: [{ state: "CHANGES_REQUESTED" }] } },
		{ commits: { nodes: [] } },
		...["ERROR", "FAILURE", "PENDING", "UNKNOWN"].map((state) => ({
			commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: { state } } }] },
		})),
	]) {
		const { api, pr } = sample();
		Object.assign(pr, patch);
		assert.notEqual((await api.read()).pr?.state, "ready", JSON.stringify(patch));
	}
	const { pr, api } = sample();
	Object.assign(pr, { reviewDecision: null, commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: null } }] } });
	assert.equal(
		(await api.read()).pr?.state,
		"ready",
		"no configured remote checks still needs a clean GitHub verdict",
	);
});

test("remote identity, author, base and ambiguous PRs are checked before any write", async () => {
	for (const patch of [
		{ baseRefName: "production" },
		{ baseRefOid: sha },
		{ headRefName: "feature" },
		{ headRepository: { nameWithOwner: "other/fork" } },
		{ author: { login: "other" } },
	]) {
		const { pr, api } = sample();
		Object.assign(pr, patch);
		await assert.rejects(api.read(), /changed/);
	}
	const { api, repo, pr, result } = sample();
	repo.pullRequests.nodes.push(pr);
	await assert.rejects(api.read(), /Multiple/);
	repo.pullRequests.nodes = [];
	repo.viewerPermission = "READ";
	await assert.rejects(api.read(), /access/);
	repo.viewerPermission = "WRITE";
	Object.assign(result, { errors: [{ message: "Incomplete data" }] });
	await assert.rejects(api.read(), /access/);
});

test("only one canonical GitHub origin is eligible and credentials never enter the target", async (t) => {
	for (const url of [
		"https://github.com/team/project.git",
		"git@github.com:team/project.git",
		"ssh://git@github.com/team/project",
	])
		assert.equal(githubRepository(url), target.repository);
	for (const url of [
		"https://private@github.com/team/project",
		"git@mirror.example:team/project",
		"https://github.com/team/project?ref=main",
		"git@github.com:team/project\nhttps://github.com/team/project",
		"https://github.com/team/..",
	])
		assert.equal(githubRepository(url), undefined);
	const { cwd } = await fixture(t);
	await git(cwd, ["remote", "add", "origin", "git@github.com:team/project.git"]);
	await git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
	assert.deepEqual(await projectOrigin(cwd), { repository: target.repository, base: "main" });
	await assert.rejects(transfer(cwd, "other/project"), /differs/);
	await git(cwd, ["remote", "set-url", "--push", "origin", "git@github.com:other/project.git"]);
	assert.equal(await projectOrigin(cwd), undefined);
	await assert.rejects(transfer(cwd, target.repository), /matching/);
});
