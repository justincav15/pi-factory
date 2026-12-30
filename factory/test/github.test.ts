// Simulate GitHub's API without credentials and exercise Git destination checks against a temporary repository.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { git } from "../workspace/git.ts";
import { pullRequests } from "../workspace/github.ts";
import { githubAPI } from "../workspace/github-api.ts";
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
		head: `refs/heads/${branch}`,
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

test("Git transports only the verified task ref and never rewrites remote history", async (t) => {
	const { cwd, dir } = await fixture(t);
	const bare = join(dir, "stand-in.git");
	await git(cwd, ["init", "-q", "--bare", bare]);
	// Replace SSH entirely. The adapter still has to use a canonical GitHub origin.
	const script = join(dir, "ssh");
	writeFileSync(
		script,
		`#!/bin/sh
case "$*" in
	*git-upload-pack*) exec git-upload-pack "$(dirname "$0")/stand-in.git" ;;
	*git-receive-pack*) exec git-receive-pack "$(dirname "$0")/stand-in.git" ;;
	*) exit 1 ;;
esac
`,
		{ mode: 0o700 },
	);
	await git(cwd, ["config", "core.sshCommand", `"${script}"`]);
	await git(cwd, ["config", "ssh.variant", "simple"]);
	await git(cwd, ["remote", "add", "origin", "git@github.com:team/project.git"]);
	const pinned = await git(cwd, ["rev-parse", "HEAD"]);
	await git(cwd, ["tag", "-a", "unrelated", "-m", "Do not publish"]);
	await git(cwd, ["config", "push.followTags", "true"]);
	await git(cwd, ["commit", "-qm", "Unrelated", "--allow-empty"]);
	const later = await git(cwd, ["rev-parse", "HEAD"]);
	const transport = await transfer(cwd, target.repository);
	await transport.push(branch, pinned);
	assert.equal(await git(bare, ["show-ref"]), `${pinned} refs/heads/${branch}`);
	await git(bare, ["update-ref", "refs/heads/main", pinned]);
	await transport.fetch("main");
	await transport.push(branch, later);
	await assert.rejects(transport.push(branch, pinned), /transfer failed/);
	assert.equal(await git(bare, ["rev-parse", branch]), later);
	assert.equal(await git(bare, ["rev-parse", "main"]), pinned);
});

test("the token transport pins the host and never forwards GitHub error bodies to agents", async (t) => {
	const token = "offline-token";
	const prior = process.env.GH_TOKEN;
	process.env.GH_TOKEN = token;
	t.after(() => {
		if (prior === undefined) delete process.env.GH_TOKEN;
		else process.env.GH_TOKEN = prior;
	});
	const request = githubAPI();
	const mock = t.mock.method(globalThis, "fetch", async () => new Response('{"value":123}'));
	assert.deepEqual(await request("graphql", { query: "query" }), { value: 123 });
	const [url, options] = mock.mock.calls[0].arguments;
	assert.equal(url, "https://api.github.com/graphql");
	assert.ok(options);
	assert.equal(options.redirect, "error");
	assert.equal(options.method, "POST");
	assert.equal(new Headers(options.headers).get("authorization"), `Bearer ${token}`);
	assert.equal(options.body, JSON.stringify({ query: "query" }));
	mock.mock.mockImplementation(async () => new Response("sensitive failure", { status: 403 }));
	await assert.rejects(request("repos/team/project/pulls/12/merge", { sha }, "PUT"), (error) => {
		assert.match(String(error), /GitHub request failed/);
		assert.doesNotMatch(String(error), /sensitive failure|offline-token/);
		return true;
	});
});
