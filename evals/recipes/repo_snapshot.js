const repo = `${args.owner}/${args.repo}`;
const [found, release, prs] = await Promise.all([
	tools.github__search_repositories({ query: `repo:${repo}`, perPage: 1, minimal_output: false }),
	tools.github__get_latest_release({ owner: args.owner, repo: args.repo }).catch(() => null),
	tools.github__search_pull_requests({ query: `repo:${repo} is:pr is:open`, perPage: 1 }),
]);
const r = (found.items ?? found)[0];
if (!r) return { error: `No repository ${repo}` };
return {
	repository: r.full_name,
	description: r.description,
	language: r.language,
	stars: r.stargazers_count,
	forks: r.forks_count,
	latest_release: release ? { tag: release.tag_name, published_at: release.published_at } : null,
	open_pull_requests: prs.total_count,
};
